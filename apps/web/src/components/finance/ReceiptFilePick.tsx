import { useRef } from "react";
import { Camera } from "lucide-react";

/**
 * Выбор файла чека: родное поле `<input type=file>` прячем (оно рисует «Choose File / No file chosen»
 * на языке браузера), вместо него — кнопка «Прикрепить чек» и имя выбранного файла или «Файл не выбран».
 * Само поле остаётся в разметке для чтеца и отправки, но визуально скрыто (`cef-file-native`).
 */
export function ReceiptFilePick({
  file,
  onPick,
  buttonLabel = "Прикрепить чек",
  inputLabel,
  disabled,
  capture,
}: {
  file: File | null;
  onPick: (file: File | undefined) => void;
  buttonLabel?: string;
  inputLabel?: string;
  disabled?: boolean;
  capture?: "environment";
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="cef-receipt cef-receipt-pick">
      <button type="button" className="cef-btn cef-receipt-btn" disabled={disabled} onClick={() => ref.current?.click()}>
        <Camera size={20} aria-hidden="true" />
        {buttonLabel}
      </button>
      <span className="cef-receipt-name" title={file?.name ?? undefined}>{file ? file.name : "Файл не выбран"}</span>
      <input
        ref={ref}
        className="cef-file-native"
        type="file"
        tabIndex={-1}
        aria-hidden="true"
        aria-label={inputLabel ?? buttonLabel}
        disabled={disabled}
        accept="image/jpeg,image/png,image/webp,application/pdf"
        capture={capture}
        onChange={(e) => { onPick(e.target.files?.[0]); e.target.value = ""; }}
      />
    </div>
  );
}
