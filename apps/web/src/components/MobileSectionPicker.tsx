export type MobileSectionOption = { id: string; label: string };

/**
 * Task 5: sticky native-select section picker shared by the mobile studio
 * (ScenarioEditor) and the mobile system pages (settings-nav, Task 7).
 * Native `<select>` (platform feature) — no new dependencies.
 */
export function MobileSectionPicker({ sections, value, onChange, label = 'Section' }: {
  sections: ReadonlyArray<MobileSectionOption>;
  value: string;
  onChange: (id: string) => void;
  label?: string;
}) {
  return (
    <div className="mobile-section-picker">
      <label className="mobile-section-picker__label">
        <span>{label}</span>
        <select
          className="mobile-section-picker__select"
          aria-label={label}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          {sections.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
