/**
 * SearchField — a search box, and visibly not a setting: no label line (the
 * accessible name is `ariaLabel`), a magnifier, a clear button while there is
 * something to clear, and a hint line that says what the search is doing
 * ("3 voices match"). Fully controlled, and nothing here is persisted — the
 * section that renders it owns the text, and whatever the search narrows.
 */
import type { ReactNode } from 'react';
import { Search, X } from 'lucide-react';

export function SearchField({
  ariaLabel,
  clearLabel,
  value,
  onChange,
  placeholder,
  hint,
}: {
  /** Required: with no visible label, this is the control's accessible name. */
  ariaLabel: string;
  /** The clear button's accessible name. */
  clearLabel: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  hint?: ReactNode;
}) {
  return (
    <div className="form-group">
      <div className="field-search">
        <span className="field-search-icon" aria-hidden>
          <Search size={15} />
        </span>
        <input
          type="text"
          className="field-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          aria-label={ariaLabel}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
        />
        {value && (
          <button type="button" className="field-search-clear" aria-label={clearLabel} onClick={() => onChange('')}>
            <X size={14} />
          </button>
        )}
      </div>
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}
