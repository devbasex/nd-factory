import { useId } from "react";

export type SelectFieldProps = {
  label: string;
  value: string;
  // 選べない選択肢は disabled にし、選べない理由を label に書く
  options: readonly { value: string; label: string; disabled?: boolean }[];
  onChange: (value: string) => void;
  disabled?: boolean;
};

export function SelectField({ label, value, options, onChange, disabled = false }: SelectFieldProps) {
  const id = useId();
  return (
    <div className="nd-field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}
