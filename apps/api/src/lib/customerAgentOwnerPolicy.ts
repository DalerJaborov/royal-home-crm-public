// Owner policy publication: fresh permissions, original revision and atomic audit.
// customer identity. Only the authenticated settings actor can publish policy.
import { z } from "zod";
import { ROLES, resolvePermissions, parsePermissionOverrides, isReadOnlyRole, customerAgentPublishRequestSchema,
  customerAgentKillRequestSchema, customerAgentRegisterRequestSchema, customerAgentOwnerStateSchema, customerAgentRefreshRequestSchema } from "@royal-home/shared";
import { prisma, type TxClient } from "../db.js";
import { isElevated, stepUpExemptRole } from "./stepUp.js";
import { settingsMaintenanceUntil, type SettingsMaintenanceActor } from "./settingsMaintenance.js";
import { decodeCustomerAgentRevision } from "./customerAgentRevision.js";
import { loadVerifiedCustomerAgentRevision, registerCurrentCustomerAgentRevision } from "./customerAgentRegistration.js";
import { createCustomerAgentMediaProviderSnapshot as createCustomerAgentProviderSnapshot, isCustomerAgentMediaProfileUpgrade, isCustomerAgentProviderRenewal } from "../ai/customerAgentProviderConfig.js";
import { loadPinnedCustomerAgentRuntime } from "./customerAgentRuntimeArchive.js";
import { decryptSecretSafe } from "../crypto.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { customerAgentRolloutConfigSchema, type CustomerAgentRevision } from "@royal-home/shared";
import { customerAgentRevisionReachable } from "./customerAgentRevisionAdvance.js";
import { isCustomerRecruitmentUpgradeV1, isCustomerRecruitmentResumeUpgradeV2 } from "./customerRecruitmentUpgrade.js";
import { customerAgentQualityContinuityUpgradeVersion, type CustomerAgentQualityContinuityUpgradeVersion } from "./customerAgentQualityContinuityUpgrade.js";

export class CustomerAgentOwnerError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
function fail(status: number, code: string): never { throw new CustomerAgentOwnerError(status,code); }
async function actorTx(tx: TxClient, id: string, elevation = true) {
  if (!z.string().uuid().safeParse(id).success) fail(401,"unauthenticated");
  const [row] = await tx.$queryRaw<Array<{ id: string; role: string; fullName: string; permissions: unknown; isActive: boolean; totpEnabled: boolean }>>`
    SELECT "id","role","fullName","permissions","isActive","totpEnabled" FROM "Agent" WHERE "id"=${id} FOR SHARE`;
  const role = z.enum(ROLES).safeParse(row?.role);
  if (!row || !row.isActive || !role.success || !["DIRECTOR","ADMIN"].includes(role.data) || isReadOnlyRole(role.data) ||
      !resolvePermissions(role.data,parsePermissionOverrides(row.permissions)).has("settings.manage")) fail(403,"settings_permission_revoked");
  if (elevation && !stepUpExemptRole(row.role) && !settingsStepUpSatisfied(row)) fail(428,"step_up_required");
  return row;
}
export function settingsStepUpSatisfied(actor: SettingsMaintenanceActor & { id: string }) {
  return stepUpExemptRole(actor.role) || isElevated(actor.id) || !!settingsMaintenanceUntil(actor);
}
/** Audit name of the post-deploy automatic routine refresh (no signed-in actor). */
export const CUSTOMER_AGENT_AUTO_REFRESH_ACTOR_NAME = "Система: автообновление версии бота после выката";
async function auditTx(tx: TxClient, actor: (SettingsMaintenanceActor & { id: string; fullName: string }) | null, action: string, entityId: string,
  meta: Record<string, string | number | boolean | null | string[]>) {
  if (!actor) {
    await tx.auditLog.create({ data: { action, entityType: "CustomerAgentPolicy", entityId, agentId: null,
      agentName: CUSTOMER_AGENT_AUTO_REFRESH_ACTOR_NAME, meta } });
    return;
  }
  const until = !isElevated(actor.id) ? settingsMaintenanceUntil(actor) : null;
  await tx.auditLog.create({ data: { action, entityType: "CustomerAgentPolicy", entityId, agentId: actor.id, agentName: actor.fullName,
    meta: { ...meta, ...(until && meta.authority !== "retained_policy_refresh" ? { authority: "settings_maintenance", settingsMaintenanceUntil: until } : {}) } } });
}
export async function registerCustomerAgentForOwner(actorId: string, raw: unknown) {
  const body = customerAgentRegisterRequestSchema.parse(raw), snapshot = createCustomerAgentProviderSnapshot();
  if (body.configId !== snapshot.configRevision) fail(409,"factory_changed");
  // Actual artifact/file awaits occur in the original registration helper;
  // callbacks run inside its SAME transaction, preserving atomic auth/audit.
  let actor: Awaited<ReturnType<typeof actorTx>> | undefined;
  const revision = await registerCurrentCustomerAgentRevision(snapshot, {
    beforeWrite: async tx => { actor = await actorTx(tx,actorId); },
    afterWrite: async (tx,value) => {
      if (!actor || !settingsStepUpSatisfied(actor)) fail(428,"step_up_required");
      await auditTx(tx,actor,"CUSTOMER_AGENT_REGISTER",value.id,{configId:body.configId,reason:body.reason});
      if (!settingsStepUpSatisfied(actor)) fail(428,"step_up_required");
    },
  });
  return { revisionId: revision.id, activated: false as const };
}
export async function readCustomerAgentOwnerState(actorId: string) {
  return prisma.$transaction(async tx => {
    await actorTx(tx,actorId,false);
    const p = await tx.customerRuntimePolicy.findUniqueOrThrow({ where: { id:"singleton" } });
    const scopes = await tx.$queryRaw<Array<{ id:string; channel:string; realmKey:string; kind:string; displayLabel:string }>>`
      SELECT s."id",s."channel",s."realmKey",s."kind",
      COALESCE(NULLIF(trim(a."title"),''),s."channel" || ' — основной аккаунт') AS "displayLabel"
      FROM "CustomerEndpointScope" s LEFT JOIN "MessengerAccount" a ON a."id"=s."messengerAccountId" WHERE
      (s."realmKey"='royal-home' AND s."kind"='NORMAL' AND s."channel" IN ('INSTAGRAM','FACEBOOK','WHATSAPP')) OR
      (s."realmKey"='customer-public' AND s."kind"='PUBLIC' AND s."channel" IN ('INSTAGRAM','FACEBOOK')) ORDER BY s."id" LIMIT 101`;
    const counts = await tx.$queryRaw<Array<{lane:string; n:bigint}>>`SELECT a."lane",count(*)::bigint AS n FROM "CustomerAgentRolloutAssignment" a
      WHERE NOT EXISTS(SELECT 1 FROM "CustomerAgentRolloutAssignment" n WHERE n."supersedesAssignmentId"=a."id") GROUP BY a."lane"`;
    return customerAgentOwnerStateSchema.parse({ policyRevision:p.policyRevision.toString(),contractVersion:p.contractVersion,rolloutMode:p.rolloutMode,
      activeAgentRevisionId:p.activeAgentRevisionId,rollout:p.rolloutConfig,capabilities:p.capabilities,
      scopes:scopes.slice(0,100).map(s=>({endpointScopeId:s.id,channel:s.channel,displayLabel:s.displayLabel.slice(0,160),surface:s.realmKey==='royal-home'?'dm':'public_comment',writeAssurance:'per_event_required'})),
      moreScopes:scopes.length>100,counts:counts.map(r=>({lane:r.lane,count:r.n.toString()})),
      disabled:['SHADOW','WEBSITE','TELEGRAM','YOUTUBE','PHONE'],
      stickyScope:'new_unassigned_only',existingPromotion:'not_implemented',dailyCap:'not_configured',
      configId:createCustomerAgentProviderSnapshot().configRevision });
  });
}
type PublishSpec = Pick<z.infer<typeof customerAgentPublishRequestSchema>, 'expectedPolicyRevision'|'rollout'|'capabilities'|'advanceIdleRevision'|'confirmMediaProfileUpgrade'|'confirmCatalogFactsUpgrade'|'confirmRecruitmentResumeUpgrade'|'confirmQualityContinuityUpgrade'|'reason'>;
type PublishAuthority = 'step_up' | 'retained_policy_refresh' | 'system_auto_refresh';
export type CustomerAgentAutoRefreshSpec = Pick<PublishSpec,'expectedPolicyRevision'|'rollout'|'capabilities'|'reason'>;

/** Post-deploy automatic adoption of an ORDINARY code revision (05.11.2026).
 * No signed-in actor: the caller (customerAgentAutoRefresh.ts) has already
 * proved prompt/tools/knowledge/limits/provider are byte-identical. Here it is
 * forced through the same routine guards as the button (same rollout share,
 * channels and capabilities, all idle checks, lineage, CAS) and can never carry
 * a quality/catalog/recruitment/media acknowledgement — those stay manual. */
/** What a system auto refresh adopted beyond code (owner 10.12.2026: no decision, a notice). */
export const CUSTOMER_AGENT_AUTO_ADOPTABLE_FIELDS=['promptHash','toolSchemaHash','knowledgeSchemaHash','knowledgeSourceHash','limits'] as const;
export function customerAgentAutoAdoptedChanges(prior:Readonly<CustomerAgentRevision>,next:Readonly<Pick<CustomerAgentRevision,typeof CUSTOMER_AGENT_AUTO_ADOPTABLE_FIELDS[number]>>):string[] {
  return CUSTOMER_AGENT_AUTO_ADOPTABLE_FIELDS.filter(field=>!isDeepStrictEqual(prior[field],next[field]));
}
export async function publishCustomerAgentAutoRefresh(spec:CustomerAgentAutoRefreshSpec) {
  return publishVerifiedCustomerAgentForOwner(null,{...spec,advanceIdleRevision:true},'system_auto_refresh');
}

/** No client policy/manifest/config overrides. This is an explicit signed-in
 * administrator action, not an automatic recovery, fallback or new grant. */
export async function refreshCurrentCustomerAgentForOwner(actorId:string,raw:unknown) {
  const body=customerAgentRefreshRequestSchema.parse(raw);
  const qualityStepUp=body.confirmQualityContinuityUpgrade===true;
  const current=await prisma.$transaction(async tx=>{
    await actorTx(tx,actorId,qualityStepUp);
    const policy=await tx.customerRuntimePolicy.findUniqueOrThrow({where:{id:'singleton'}});
    if(policy.policyRevision.toString()!==body.expectedPolicyRevision) fail(409,'policy_changed');
    if(policy.contractVersion!=='scoped'||policy.rolloutMode!=='ACTIVE') fail(409,'routine_refresh_requires_active_policy');
    const rollout=customerAgentRolloutConfigSchema.safeParse(policy.rolloutConfig);
    if(!rollout.success||policy.activeAgentRevisionId!==rollout.data.candidateRevisionId) fail(409,'routine_refresh_policy_invalid');
    return {policy,rollout:rollout.data,capabilities:customerAgentOwnerStateSchema.shape.capabilities.parse(policy.capabilities)};
  });
  const factory=createCustomerAgentProviderSnapshot();
  const revision=await registerCurrentCustomerAgentRevision(factory,{
    beforeWrite:async tx=>{await actorTx(tx,actorId,qualityStepUp);},
    afterWrite:async(tx,value)=>{
      const actor=await actorTx(tx,actorId,qualityStepUp);
      await auditTx(tx,actor,'CUSTOMER_AGENT_REGISTER',value.id,{configId:factory.configRevision,reason:body.reason,authority:'retained_policy_refresh'});
    },
  });
  if(revision.id===current.policy.activeAgentRevisionId) {
    if(body.confirmRecruitmentResumeUpgrade) fail(409,'recruitment_resume_upgrade_not_required');
    if(body.confirmQualityContinuityUpgrade) fail(409,'quality_continuity_upgrade_not_required');
    const verified=await loadVerifiedCustomerAgentRevision(revision);
    if(verified.status!=='current') fail(409,'revision_not_current');
    return prisma.$transaction(async tx=>{
      await actorTx(tx,actorId,qualityStepUp);
      const row=await tx.customerRuntimePolicy.findUniqueOrThrow({where:{id:'singleton'}});
      if(row.policyRevision.toString()!==body.expectedPolicyRevision) fail(409,'policy_changed');
      if(row.contractVersion!==current.policy.contractVersion||row.rolloutMode!==current.policy.rolloutMode||
        row.activeAgentRevisionId!==revision.id||!isDeepStrictEqual(row.rolloutConfig,current.policy.rolloutConfig)||
        !isDeepStrictEqual(row.capabilities,current.policy.capabilities)) fail(409,'routine_refresh_configuration_changed');
      return {policyRevision:row.policyRevision.toString(),rolloutMode:row.rolloutMode,alreadyCurrent:true};
    });
  }
  const old=await prisma.customerAgentRevision.findUnique({where:{id:current.policy.activeAgentRevisionId!}});
  if(!old) fail(409,'revision_advance_original_missing');
  const prior=decodeCustomerAgentRevision(old);
  return publishVerifiedCustomerAgentForOwner(actorId,{
    expectedPolicyRevision:body.expectedPolicyRevision,reason:body.reason,
    rollout:{...current.rollout,candidateRevisionId:revision.id,cohortId:randomUUID()},
    capabilities:current.capabilities,advanceIdleRevision:true,
    ...(body.confirmRecruitmentResumeUpgrade?{confirmRecruitmentResumeUpgrade:true as const}:{}),
    ...(body.confirmQualityContinuityUpgrade?{confirmQualityContinuityUpgrade:true as const}:{}),
    ...((prior.toolSchemaHash!==revision.toolSchemaHash||prior.knowledgeSchemaHash!==revision.knowledgeSchemaHash) &&
      customerAgentQualityContinuityUpgradeVersion(prior,revision)===null?{confirmCatalogFactsUpgrade:true as const}:{}),
  },'retained_policy_refresh');
}

export async function publishCustomerAgentForOwner(actorId:string,raw:unknown) {
  return publishVerifiedCustomerAgentForOwner(actorId,customerAgentPublishRequestSchema.parse(raw),'step_up');
}
async function publishVerifiedCustomerAgentForOwner(actorId:string|null,body:PublishSpec,authority:PublishAuthority) {
  const system=authority==='system_auto_refresh';
  if(system!==(actorId===null)) fail(403,'settings_permission_revoked');
  if(system&&(body.confirmQualityContinuityUpgrade||body.confirmCatalogFactsUpgrade||body.confirmRecruitmentResumeUpgrade||body.confirmMediaProfileUpgrade||!body.advanceIdleRevision))
    fail(409,'auto_refresh_requires_owner');
  const routine=authority!=='step_up';
  const requiresStepUp=!routine||body.confirmQualityContinuityUpgrade===true;
  const principalTx=(tx:TxClient)=>actorId===null?Promise.resolve(null):actorTx(tx,actorId,requiresStepUp);
  // Authorize before artifact reads AND reread after those awaits in final TX.
  await prisma.$transaction(tx=>principalTx(tx));
  const stored=await prisma.customerAgentRevision.findUnique({where:{id:body.rollout.candidateRevisionId}});
  if(!stored) fail(409,"revision_not_registered");
  const verified=await loadVerifiedCustomerAgentRevision(decodeCustomerAgentRevision(stored));
  if(verified.status!=='current') fail(409,"revision_not_current");
  const factory=createCustomerAgentProviderSnapshot();
  if(verified.snapshot.configRevision!==factory.configRevision || verified.snapshot.budget.maxDailyUsd!==null) fail(409,"spending_configuration_not_supported");
  return prisma.$transaction(async tx=>{
    const actor=await principalTx(tx);
    // Lock credentials BEFORE scopes/policy. Rotation cannot acquire opposite
    // locks after our policy row. Values stay inside server, never audit/result.
    await tx.$queryRaw`SELECT "id" FROM "Settings" WHERE "id"='singleton' FOR SHARE`;
    const scopeIds=[...new Set(body.rollout.allowed.map(v=>v.endpointScopeId))].sort();
    const accountIds=await tx.$queryRaw<Array<{id:string}>>`SELECT DISTINCT "messengerAccountId" AS id FROM "CustomerEndpointScope"
      WHERE "id"=ANY(${scopeIds}::text[]) AND "messengerAccountId" IS NOT NULL`;
    for(const id of accountIds.map(a=>a.id).sort()) await tx.$queryRaw`SELECT "id" FROM "MessengerAccount" WHERE "id"=${id} FOR SHARE`;
    for(const id of scopeIds) await tx.$queryRaw`SELECT "id" FROM "CustomerEndpointScope" WHERE "id"=${id} FOR SHARE`;
    for(const expected of body.rollout.allowed) {
      const scope=await tx.customerEndpointScope.findUnique({where:{id:expected.endpointScopeId}});
      const permitted=expected.surface==='dm' ? ['INSTAGRAM','FACEBOOK','WHATSAPP'] : ['INSTAGRAM','FACEBOOK'];
      if(!scope || scope.channel!==expected.channel || !permitted.includes(expected.channel) ||
        scope.kind!==(expected.surface==='dm'?'NORMAL':'PUBLIC') || scope.realmKey!==(expected.surface==='dm'?'royal-home':'customer-public')) fail(409,"scope_not_supported");
      if(scope.messengerAccountId) {
        const account=await tx.messengerAccount.findUnique({where:{id:scope.messengerAccountId}});
        if(!account?.enabled || account.channel!==scope.channel || !decryptSecretSafe(account.token) ||
          (expected.surface==='dm' ? scope.transportKey!==`messenger-account:${account.id}`
            : ![account.externalId,account.messagingId,...account.extraExternalIds].includes(scope.publicResourceId))) fail(409,"installation_disabled");
      } else if(expected.surface==='public_comment') {
        const settings=await tx.settings.findUniqueOrThrow({where:{id:'singleton'}});
        if(scope.channel!=='FACEBOOK' || scope.publicResourceId!==settings.metaPageId || scope.transportKey!==`public:FACEBOOK:${settings.metaPageId}` ||
          !scope.publicCredentialFingerprint || !decryptSecretSafe(settings.metaPageToken) || !decryptSecretSafe(settings.metaAppSecret)) fail(409,"public_installation_unbound");
      } else {
        const settings=await tx.settings.findUniqueOrThrow({where:{id:'singleton'}});
        const ok=scope.channel==='WHATSAPP' ? !!settings.metaWaPhoneId&&!!decryptSecretSafe(settings.metaWaToken)&&!!decryptSecretSafe(settings.metaAppSecret)&&scope.transportKey===`settings:WHATSAPP:${settings.metaWaPhoneId}`
          :scope.channel==='FACEBOOK'&&!!settings.metaPageId&&!!decryptSecretSafe(settings.metaPageToken)&&!!decryptSecretSafe(settings.metaAppSecret)&&scope.transportKey===`settings:FACEBOOK:${settings.metaPageId}`;
        if(!ok) fail(409,"settings_installation_unbound");
      }
    }
    const [current]=await tx.$queryRaw<Array<{policyRevision:bigint;contractVersion:string;rolloutMode:string;activeAgentRevisionId:string|null;rolloutConfig:unknown;capabilities:unknown}>>`
      SELECT "policyRevision","contractVersion","rolloutMode","activeAgentRevisionId","rolloutConfig","capabilities" FROM "CustomerRuntimePolicy" WHERE "id"='singleton' FOR UPDATE`;
    if(!current || current.policyRevision.toString()!==body.expectedPolicyRevision) fail(409,"policy_changed");
    if(routine) {
      const before=customerAgentRolloutConfigSchema.safeParse(current.rolloutConfig);
      if(current.contractVersion!=='scoped'||current.rolloutMode!=='ACTIVE'||!before.success||
        current.activeAgentRevisionId!==before.data.candidateRevisionId||!body.advanceIdleRevision||body.confirmMediaProfileUpgrade||
        !isDeepStrictEqual({...body.rollout,candidateRevisionId:before.data.candidateRevisionId,cohortId:before.data.cohortId},before.data)||
        !isDeepStrictEqual(customerAgentOwnerStateSchema.shape.capabilities.parse(current.capabilities),body.capabilities)) fail(409,'routine_refresh_configuration_changed');
    }
    let autoAdoptedChanges:string[]=[];
    let recruitmentProtocolUpgrade=false, recruitmentResumeUpgrade=false, providerRenewal=false, qualityContinuityVersion:CustomerAgentQualityContinuityUpgradeVersion|null=null;
    if(body.confirmRecruitmentResumeUpgrade&&!body.advanceIdleRevision) fail(409,'recruitment_resume_upgrade_requires_idle');
    if(body.confirmQualityContinuityUpgrade&&!body.advanceIdleRevision) fail(409,'quality_continuity_upgrade_requires_idle');
    // Updating existing CORE requires an explicit owner-approved idle edge.
    // Assignments, original sources and receipts are never rewritten.
    const [incumbent]=await tx.$queryRaw<Array<{blocked:boolean}>>`SELECT EXISTS(SELECT 1 FROM "CustomerAgentRolloutAssignment" WHERE "lane"='CORE'
      AND NOT customer_agent_revision_reachable("candidateRevisionId","cohortId",${body.rollout.candidateRevisionId},${body.rollout.cohortId})) AS blocked`;
    if(incumbent?.blocked && !body.advanceIdleRevision) fail(409,"existing_core_requires_idle_promotion");
    // ONE idle door, the same SQL function the advance trigger calls (migration
    // 20261126190000): an orphaned CLAIMED ticket past lease+deadline is not in-flight.
    const [inflight]=await tx.$queryRaw<Array<{blocked:boolean}>>`SELECT customer_agent_core_requires_idle() AS blocked`;
    // Current policyRevision is also an execution/credential fence. Until the
    // separate enrollment-only CAS below is reviewed, never silently invalidate
    // READY/RAW turns merely to change a percentage. Kill remains unconditional.
    if(inflight?.blocked) fail(409,"core_work_requires_idle_publication");
    const [cohort]=await tx.$queryRaw<Array<{blocked:boolean}>>`SELECT EXISTS(SELECT 1 FROM "CustomerAgentRolloutAssignment" WHERE "cohortId"=${body.rollout.cohortId}
      AND "candidateRevisionId" IS DISTINCT FROM ${body.rollout.candidateRevisionId}) AS blocked`;
    if(cohort?.blocked) fail(409,"cohort_candidate_immutable");
    if(body.advanceIdleRevision) {
      const before=customerAgentRolloutConfigSchema.safeParse(current.rolloutConfig);
      if(!before.success || current.activeAgentRevisionId!==before.data.candidateRevisionId ||
        current.activeAgentRevisionId===body.rollout.candidateRevisionId || before.data.cohortId===body.rollout.cohortId) fail(409,"revision_advance_invalid");
      const old=await tx.customerAgentRevision.findUnique({where:{id:current.activeAgentRevisionId!}});
      if(!old) fail(409,"revision_advance_original_missing");
      const prior=decodeCustomerAgentRevision(old), next=verified.revision;
      // Owner 30.11/10.12.2026: the bot adopts EVERY release by itself (instructions,
      // tools, knowledge, limits, upgrade pairs); the director only gets a notice.
      // The system path still copies share/channels/capabilities unchanged (routine
      // check above), keeps every idle/lineage/CAS guard, and never adopts a
      // provider (model/price) change: that one stays the owner's money decision.
      const autoApproved=system;
      if(autoApproved) autoAdoptedChanges=customerAgentAutoAdoptedChanges(prior,next);
      // Ordinary hotfixes cannot change instructions. The reviewed recruitment
      // v1 pair pins BOTH prompt and tool definitions and still requires the
      // existing catalog acknowledgement and all configuration/idle guards.
      for(const field of ['knowledgeSourceHash','limits'] as const)
        if(!autoApproved&&!isDeepStrictEqual(prior[field],next[field])) fail(409,"revision_advance_configuration_changed");
      const catalogChanged = prior.knowledgeSchemaHash !== next.knowledgeSchemaHash || prior.toolSchemaHash !== next.toolSchemaHash;
      // The exact v3→v4 validity/price renewal keeps model, tools and limits: it
      // counts as the SAME provider for every guard below (29.11.2026).
      providerRenewal=isCustomerAgentProviderRenewal(prior,next);
      const profileChanged=(prior.providerProfileHash!==next.providerProfileHash || prior.providerPolicyHash!==next.providerPolicyHash) && !providerRenewal;
      const resumePair=isCustomerRecruitmentResumeUpgradeV2(prior,next);
      qualityContinuityVersion=customerAgentQualityContinuityUpgradeVersion(prior,next);const qualityContinuityPair=qualityContinuityVersion!==null;
      if(resumePair&&!body.confirmRecruitmentResumeUpgrade&&!autoApproved) fail(409,'recruitment_resume_upgrade_confirmation_required');
      if(body.confirmRecruitmentResumeUpgrade&&!resumePair) fail(409,'recruitment_resume_upgrade_not_qualified');
      recruitmentResumeUpgrade=resumePair&&body.confirmRecruitmentResumeUpgrade===true;
      const qualityContinuityUpgrade=qualityContinuityPair&&body.confirmQualityContinuityUpgrade===true;
      if(qualityContinuityPair&&!body.confirmQualityContinuityUpgrade&&!autoApproved) fail(409,'quality_continuity_upgrade_confirmation_required');
      if(body.confirmQualityContinuityUpgrade&&!qualityContinuityPair) fail(409,'quality_continuity_upgrade_not_qualified');
      recruitmentProtocolUpgrade=recruitmentResumeUpgrade || body.confirmCatalogFactsUpgrade===true && isCustomerRecruitmentUpgradeV1(prior,next);
      if(prior.promptHash!==next.promptHash && !recruitmentProtocolUpgrade && !qualityContinuityUpgrade && !autoApproved) fail(409,"revision_advance_configuration_changed");
      // The exact quality pair separately acknowledges its pinned delivery-proof
      // schema. It cannot acknowledge any other catalog/tool change.
      if (qualityContinuityUpgrade && body.confirmCatalogFactsUpgrade) fail(409,"quality_continuity_upgrade_configuration_changed");
      if (catalogChanged && !body.confirmCatalogFactsUpgrade && !recruitmentResumeUpgrade && !qualityContinuityUpgrade && !autoApproved) fail(409,"catalog_facts_upgrade_confirmation_required");
      if (!catalogChanged && body.confirmCatalogFactsUpgrade && !recruitmentResumeUpgrade) fail(409,"catalog_facts_upgrade_not_required");
      if ((catalogChanged || recruitmentResumeUpgrade || qualityContinuityUpgrade) && (profileChanged ||
        !isDeepStrictEqual([...before.data.allowed].sort((a,b)=>a.endpointScopeId.localeCompare(b.endpointScopeId)),
          [...body.rollout.allowed].sort((a,b)=>a.endpointScopeId.localeCompare(b.endpointScopeId))) ||
        before.data.percentBasisPoints !== body.rollout.percentBasisPoints ||
        !isDeepStrictEqual(customerAgentOwnerStateSchema.shape.capabilities.parse(current.capabilities),body.capabilities))) {
        fail(409,qualityContinuityUpgrade?"quality_continuity_upgrade_configuration_changed":"catalog_facts_upgrade_configuration_changed");
      }
      if(routine&&profileChanged) fail(409,'routine_refresh_provider_changed');
      if(profileChanged) {
        if(!body.confirmMediaProfileUpgrade) fail(409,"media_profile_upgrade_confirmation_required");
        const originalRuntime=await loadPinnedCustomerAgentRuntime(prior,tx);
        if(originalRuntime.status!=="current" || !isCustomerAgentMediaProfileUpgrade(originalRuntime.snapshot,verified.snapshot) ||
          !isDeepStrictEqual([...before.data.allowed].sort((a,b)=>a.endpointScopeId.localeCompare(b.endpointScopeId)),
            [...body.rollout.allowed].sort((a,b)=>a.endpointScopeId.localeCompare(b.endpointScopeId))) || before.data.percentBasisPoints!==body.rollout.percentBasisPoints ||
          !isDeepStrictEqual(customerAgentOwnerStateSchema.shape.capabilities.parse(current.capabilities),body.capabilities)) fail(409,"media_profile_upgrade_not_qualified");
      } else if(body.confirmMediaProfileUpgrade) fail(409,"media_profile_upgrade_not_required");
      const roots=await tx.$queryRaw<Array<{candidateRevisionId:string;cohortId:string}>>`SELECT DISTINCT "candidateRevisionId","cohortId"
        FROM "CustomerAgentRolloutAssignment" WHERE "lane"='CORE' LIMIT 1001`;
      if(roots.length>1000) fail(409,"revision_advance_unbounded");
      for(const root of roots) if(!await customerAgentRevisionReachable(tx,root,before.data.candidateRevisionId,before.data.cohortId)) fail(409,"revision_advance_unrelated_subject");
      await tx.$executeRaw`INSERT INTO "CustomerAgentRevisionAdvance" ("id","fromRevisionId","fromCohortId","toRevisionId","toCohortId","policyRevision","approvedAt")
        VALUES (${randomUUID()},${before.data.candidateRevisionId},${before.data.cohortId},${body.rollout.candidateRevisionId},${body.rollout.cohortId},${current.policyRevision+1n},now())`;
      // Check the proposed complete lineage before committing the publication,
      // not only roots→OLD candidate. Failure rolls this tentative edge back.
      for(const root of roots) if(!await customerAgentRevisionReachable(tx,root,body.rollout.candidateRevisionId,body.rollout.cohortId))
        fail(409,"revision_advance_target_unreachable");
    }
    if(requiresStepUp&&(!actor||!settingsStepUpSatisfied(actor))) fail(428,"step_up_required");
    const [updated]=await tx.$queryRaw<Array<{policyRevision:bigint}>>`UPDATE "CustomerRuntimePolicy" SET "contractVersion"='scoped',"rolloutMode"='ACTIVE',
      "activeAgentRevisionId"=${body.rollout.candidateRevisionId},"rolloutConfig"=${JSON.stringify(body.rollout)}::jsonb,"policyRevision"="policyRevision"+1,
      "capabilities"=${JSON.stringify(body.capabilities)}::jsonb,"updatedAt"=now() WHERE "id"='singleton' AND "policyRevision"=${BigInt(body.expectedPolicyRevision)} RETURNING "policyRevision"`;
    if(!updated) fail(409,"policy_changed");
    await auditTx(tx,actor,'CUSTOMER_AGENT_PUBLISH','singleton',{oldRevision:current.policyRevision.toString(),newRevision:updated.policyRevision.toString(),
      candidate:body.rollout.candidateRevisionId,cohort:body.rollout.cohortId,percentBasisPoints:body.rollout.percentBasisPoints,
      scopes:scopeIds,configId:factory.configRevision,paidConfirmed:routine?null:true,noDailyCapAcknowledged:routine?null:true,
      authority:body.confirmQualityContinuityUpgrade&&routine?'quality_continuity_step_up':authority,
      routineRefresh:routine,retainedPaidAuthority:routine,idleRevisionAdvanced:body.advanceIdleRevision===true,
      catalogFactsUpgrade:body.confirmCatalogFactsUpgrade===true,
      recruitmentProtocolUpgrade,
      recruitmentResumeUpgradeVersion:recruitmentResumeUpgrade?'v2':null,
      qualityContinuityUpgradeVersion:body.confirmQualityContinuityUpgrade?qualityContinuityVersion:null,
      mediaProfileUpgrade:body.confirmMediaProfileUpgrade===true,providerRenewal,autoAdoptedChanges,reason:body.reason});
    if(requiresStepUp&&(!actor||!settingsStepUpSatisfied(actor))) fail(428,"step_up_required");
    return {policyRevision:updated.policyRevision.toString(),rolloutMode:'ACTIVE',existingPromotion:'not_implemented'};
  });
}
export async function killCustomerAgentForOwner(actorId:string,raw:unknown) {
  const body=customerAgentKillRequestSchema.parse(raw);
  return prisma.$transaction(async tx=>{
    const actor=await actorTx(tx,actorId);
    const [row]=await tx.$queryRaw<Array<{policyRevision:bigint;rolloutMode:string}>>`
      SELECT "policyRevision","rolloutMode" FROM "CustomerRuntimePolicy" WHERE "id"='singleton' FOR UPDATE`;
    if(!row || row.policyRevision.toString()!==body.expectedPolicyRevision) fail(409,"policy_changed");
    if(!settingsStepUpSatisfied(actor)) fail(428,"step_up_required");
    const [updated]=await tx.$queryRaw<Array<{policyRevision:bigint}>>`UPDATE "CustomerRuntimePolicy" SET "rolloutMode"='OFF',
      "policyRevision"="policyRevision"+1,"updatedAt"=now() WHERE "id"='singleton' RETURNING "policyRevision"`;
    await auditTx(tx,actor,'CUSTOMER_AGENT_KILL','singleton',{oldRevision:row.policyRevision.toString(),newRevision:updated.policyRevision.toString(),reason:body.reason});
    if(!settingsStepUpSatisfied(actor)) fail(428,"step_up_required");
    return {policyRevision:updated.policyRevision.toString(),rolloutMode:'OFF'};
  });
}
