import type { ExtensionFieldManifest } from '../../../../../packages/contracts/src/extensions.js';
import { Checkbox, Field, Input, Select, Textarea } from '../ui/index.js';

export function ManifestFieldEditor({ fields, value, advanced, onChange }: { fields: ExtensionFieldManifest[]; value: Record<string, unknown>; advanced: boolean; onChange: (value: Record<string, unknown>) => void }) {
  const visible = fields.filter((field) => advanced || field.advanced !== true);
  return <div className="manifest-fields">{visible.map((field) => {
    const current = value[field.key] ?? field.defaultValue ?? '';
    const update = (next: unknown) => onChange({ ...value, [field.key]: next });
    if (field.kind === 'boolean') return <Checkbox key={field.key} label={<span><strong>{field.label}</strong>{field.description ? <small>{field.description}</small> : null}</span>} checked={current === true} onChange={(event) => update(event.target.checked)} />;
    if (field.kind === 'select') return <Field key={field.key} label={field.label} htmlFor={`manifest-${field.key}`} hint={field.description}><Select id={`manifest-${field.key}`} value={String(current)} onChange={(event) => update(event.target.value)}>{field.options?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</Select></Field>;
    if (field.kind === 'textarea') return <Field key={field.key} label={field.label} htmlFor={`manifest-${field.key}`} hint={field.description}><Textarea id={`manifest-${field.key}`} rows={3} value={String(current)} onChange={(event) => update(event.target.value)} /></Field>;
    return <Field key={field.key} label={field.label} htmlFor={`manifest-${field.key}`} hint={field.description}><Input id={`manifest-${field.key}`} type={field.kind === 'integer' || field.kind === 'number' ? 'number' : 'text'} min={field.minimum} max={field.maximum} value={String(current)} onChange={(event) => update(field.kind === 'integer' || field.kind === 'number' ? Number(event.target.value) : event.target.value)} /></Field>;
  })}</div>;
}
