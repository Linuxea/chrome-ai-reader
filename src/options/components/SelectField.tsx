/**
 * SelectField — labeled `<select>`, the immediate-save select: the section
 * wires `onChange` to a store action that writes on change (D-2). The
 * children are the options / option groups. `id` is also the label's
 * `htmlFor`, so it has to be unique on the page.
 */
import type { ReactNode } from 'react';

export function SelectField({
  id,
  label,
  value,
  onChange,
  children,
  hint,
  disabled = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <div className="form-group">
      <label className="field-label" htmlFor={id}>
        <span>{label}</span>
      </label>
      <select
        id={id}
        className="field-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
      >
        {children}
      </select>
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}
