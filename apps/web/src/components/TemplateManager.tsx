import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronUp, Copy, FilePlus2, LayoutTemplate, Plus, Save, Trash2, X } from 'lucide-react';
import { queryClient } from '../query.js';
import { createDocumentTemplate, deleteDocumentTemplate, updateDocumentTemplate, useDocumentTemplates } from '../api/template-queries.js';
import { runKeys } from '../api/query-keys.js';
import type { DocumentTemplateBlock, DocumentTemplateDefinition, DocumentTemplateView } from '../types.js';
import '../styles/template-manager.css';

export type TemplateManagerProps = { open: boolean; onClose: () => void };

const TYPE_LABELS: Record<string, string> = {
  position_paper: 'Position paper',
  working_paper: 'Working paper',
  draft_resolution: 'Draft resolution',
};

const BLOCK_KINDS: DocumentTemplateBlock['kind'][] = ['masthead', 'metadata', 'heading', 'rich_text', 'clause_list', 'signature'];
const BINDINGS: DocumentTemplateBlock['binding'][] = ['static', 'committee', 'country', 'title', 'topic', 'preambulatory_clauses', 'operative_clauses', 'sponsors', 'signatories'];

const sampleText: Record<DocumentTemplateBlock['binding'], string> = {
  static: '',
  committee: 'Disarmament and International Security Committee',
  country: 'Republic of Indonesia',
  title: 'Maritime security and regional cooperation',
  topic: 'Strengthening cooperative maritime security',
  preambulatory_clauses: 'Recalling the purposes and principles of the Charter of the United Nations,',
  operative_clauses: 'Calls upon Member States to strengthen voluntary information-sharing mechanisms;',
  sponsors: 'Indonesia · Kenya · Japan',
  signatories: 'Brazil · Norway · Singapore',
};

function cloneTemplate(template: DocumentTemplateView): DocumentTemplateView {
  return structuredClone(template);
}

function blockPreview(block: DocumentTemplateBlock): string {
  return block.binding === 'static' ? block.staticText || block.placeholder || block.label : sampleText[block.binding] || block.placeholder || block.label;
}

function paperStyle(definition: DocumentTemplateDefinition): CSSProperties {
  return {
    '--template-font': definition.page.fontFamily === 'serif' ? 'Georgia, Cambria, serif' : 'Inter, ui-sans-serif, sans-serif',
    '--template-line': definition.page.lineHeight,
    '--template-margin': `${Math.max(8, Math.min(40, definition.page.marginMm)) * 1.55}px`,
  } as CSSProperties;
}

function blockStyle(block: DocumentTemplateBlock): CSSProperties {
  const sizes = { xs: 10, sm: 12, md: 14, lg: 18, xl: 24 };
  const spaces = { none: 0, xs: 5, sm: 10, md: 16, lg: 24 };
  return {
    textAlign: block.style.align,
    fontSize: sizes[block.style.fontSize],
    fontWeight: block.style.weight === 'bold' ? 700 : block.style.weight === 'medium' ? 600 : 400,
    fontStyle: block.style.italic ? 'italic' : 'normal',
    textTransform: block.style.uppercase ? 'uppercase' : 'none',
    marginBottom: spaces[block.style.spacingAfter],
    marginLeft: block.style.indent * 14,
    paddingBottom: block.style.dividerAfter ? 8 : 0,
    borderBottom: block.style.dividerAfter ? '1px solid #343530' : undefined,
  };
}

function newBlock(index: number): DocumentTemplateBlock {
  return {
    id: `block_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`,
    kind: 'rich_text', binding: 'static', label: `Section ${index + 1}`, required: false,
    guidance: 'Explain what the agent should contribute to this section.',
    placeholder: 'Section content', staticText: 'New section',
    style: { align: 'left', fontSize: 'md', weight: 'regular', italic: false, uppercase: false, dividerAfter: false, spacingAfter: 'sm', indent: 0 },
  };
}

export function TemplateManager({ open, onClose }: TemplateManagerProps) {
  const templatesQ = useDocumentTemplates();
  const templates = templatesQ.data ?? [];
  const [draft, setDraft] = useState<DocumentTemplateView | undefined>();
  const [selectedBlockId, setSelectedBlockId] = useState<string | undefined>();
  const [pending, setPending] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();

  useEffect(() => {
    if (!open) { setDraft(undefined); setSelectedBlockId(undefined); setNotice(undefined); }
  }, [open]);

  const selectedIndex = draft?.definition.blocks.findIndex((item) => item.id === selectedBlockId) ?? -1;
  const selected = selectedIndex >= 0 ? draft?.definition.blocks[selectedIndex] : undefined;
  const grouped = useMemo(() => {
    const result = new Map<string, DocumentTemplateView[]>();
    for (const item of templates) result.set(item.documentType, [...(result.get(item.documentType) ?? []), item]);
    return [...result.entries()];
  }, [templates]);

  if (!open) return null;

  const patchDraft = (patch: Partial<DocumentTemplateView>) => setDraft((current) => current ? { ...current, ...patch } : current);
  const patchDefinition = (patch: Partial<DocumentTemplateDefinition>) => setDraft((current) => current ? { ...current, definition: { ...current.definition, ...patch } } : current);
  const patchSelected = (patch: Partial<DocumentTemplateBlock>) => setDraft((current) => {
    if (!current || selectedIndex < 0) return current;
    const blocks = [...current.definition.blocks];
    blocks[selectedIndex] = { ...blocks[selectedIndex]!, ...patch };
    return { ...current, definition: { ...current.definition, blocks } };
  });
  const patchSelectedStyle = (patch: Partial<DocumentTemplateBlock['style']>) => {
    if (!selected) return;
    patchSelected({ style: { ...selected.style, ...patch } });
  };

  const duplicate = async (template: DocumentTemplateView) => {
    setPending(`duplicate:${template.id}`); setNotice(undefined);
    try {
      const created = await createDocumentTemplate({ name: `${template.name} copy`, documentType: template.documentType, description: template.description, definition: structuredClone(template.definition) });
      await queryClient.invalidateQueries({ queryKey: runKeys.documentTemplates });
      setDraft(cloneTemplate(created)); setSelectedBlockId(created.definition.blocks[0]?.id);
    } catch (error) { setNotice(error instanceof Error ? error.message : 'The template could not be duplicated.'); }
    finally { setPending(undefined); }
  };

  const save = async () => {
    if (!draft) return;
    setPending('save'); setNotice(undefined);
    try {
      const saved = await updateDocumentTemplate(draft.id, { name: draft.name, documentType: draft.documentType, description: draft.description, definition: draft.definition });
      setDraft(cloneTemplate(saved));
      await queryClient.invalidateQueries({ queryKey: runKeys.documentTemplates });
      setNotice(`Saved version ${saved.version}. Existing runs keep their snapshots.`);
    } catch (error) { setNotice(error instanceof Error ? error.message : 'The template could not save.'); }
    finally { setPending(undefined); }
  };

  const remove = async (template: DocumentTemplateView) => {
    setPending(`delete:${template.id}`); setNotice(undefined);
    try { await deleteDocumentTemplate(template.id); await queryClient.invalidateQueries({ queryKey: runKeys.documentTemplates }); }
    catch (error) { setNotice(error instanceof Error ? error.message : 'The template could not be deleted.'); }
    finally { setPending(undefined); }
  };

  const addBlock = () => setDraft((current) => {
    if (!current) return current;
    const added = newBlock(current.definition.blocks.length);
    setSelectedBlockId(added.id);
    return { ...current, definition: { ...current.definition, blocks: [...current.definition.blocks, added] } };
  });

  const moveSelected = (direction: -1 | 1) => setDraft((current) => {
    if (!current || selectedIndex < 0) return current;
    const next = selectedIndex + direction;
    if (next < 0 || next >= current.definition.blocks.length) return current;
    const blocks = [...current.definition.blocks];
    [blocks[selectedIndex], blocks[next]] = [blocks[next]!, blocks[selectedIndex]!];
    return { ...current, definition: { ...current.definition, blocks } };
  });

  const deleteSelected = () => setDraft((current) => {
    if (!current || selectedIndex < 0 || current.definition.blocks.length <= 1) return current;
    const blocks = current.definition.blocks.filter((_, index) => index !== selectedIndex);
    setSelectedBlockId(blocks[Math.min(selectedIndex, blocks.length - 1)]?.id);
    return { ...current, definition: { ...current.definition, blocks } };
  });

  return (
    <div className="template-manager" role="dialog" aria-modal="true" aria-label="Document template manager">
      {!draft ? (
        <>
          <header className="template-library__header">
            <div><span>Run manager</span><h1>Document templates</h1><p>Templates guide external agents and render immutable run documents.</p></div>
            <button type="button" className="btn btn--icon" aria-label="Close template manager" onClick={onClose}><X size={18} /></button>
          </header>
          <main className="template-library">
            {templatesQ.isLoading ? <p className="template-library__status">Loading template library…</p> : null}
            {templatesQ.isError ? <p className="template-library__status is-error">The template library could not be loaded.</p> : null}
            {grouped.map(([type, items]) => (
              <section key={type} className="template-library__group">
                <div className="template-library__group-head"><div><span>{TYPE_LABELS[type] ?? type.replaceAll('_', ' ')}</span><strong>{items.length} template{items.length === 1 ? '' : 's'}</strong></div><button type="button" className="btn btn--ghost btn--sm" onClick={() => void duplicate(items[0]!)}><FilePlus2 size={14} />New from default</button></div>
                <div className="template-library__rows">
                  {items.map((item) => (
                    <article key={item.id} className="template-library__row">
                      <span className="template-library__glyph"><LayoutTemplate size={18} /></span>
                      <button type="button" className="template-library__identity" onClick={() => { setDraft(cloneTemplate(item)); setSelectedBlockId(item.definition.blocks[0]?.id); }}><strong>{item.name}</strong><span>{item.description || 'No description'}</span></button>
                      <span className="template-library__version">v{item.version}{item.builtIn ? ' · default' : ''}</span>
                      <button type="button" className="btn btn--icon btn--sm" aria-label={`Duplicate ${item.name}`} disabled={pending !== undefined} onClick={() => void duplicate(item)}><Copy size={14} /></button>
                      <button type="button" className="btn btn--icon btn--sm" aria-label={`Delete ${item.name}`} disabled={item.builtIn || pending !== undefined} onClick={() => void remove(item)}><Trash2 size={14} /></button>
                    </article>
                  ))}
                </div>
              </section>
            ))}
            {notice ? <p className="template-library__notice" role="status">{notice}</p> : null}
          </main>
        </>
      ) : (
        <>
          <header className="template-studio__header">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => { setDraft(undefined); setSelectedBlockId(undefined); }}><ArrowLeft size={15} />Library</button>
            <div className="template-studio__identity"><input value={draft.name} aria-label="Template name" onChange={(event) => patchDraft({ name: event.target.value })} /><span>{TYPE_LABELS[draft.documentType] ?? draft.documentType} · version {draft.version}</span></div>
            <div className="template-studio__actions"><span className="template-studio__snapshot"><Check size={13} />Run snapshots stay immutable</span><button type="button" className="btn btn--primary" disabled={pending !== undefined || !draft.name.trim()} onClick={() => void save()}><Save size={15} />{pending === 'save' ? 'Saving…' : 'Save template'}</button><button type="button" className="btn btn--icon" aria-label="Close template manager" onClick={onClose}><X size={18} /></button></div>
          </header>
          <div className="template-studio__subbar">
            <label>Type<select value={draft.documentType} onChange={(event) => patchDraft({ documentType: event.target.value })}>{['position_paper', 'working_paper', 'draft_resolution'].map((type) => <option key={type} value={type}>{TYPE_LABELS[type]}</option>)}</select></label>
            <label>Page<select value={draft.definition.page.size} onChange={(event) => patchDefinition({ page: { ...draft.definition.page, size: event.target.value as 'A4' | 'letter' } })}><option value="A4">A4</option><option value="letter">US Letter</option></select></label>
            <label>Typeface<select value={draft.definition.page.fontFamily} onChange={(event) => patchDefinition({ page: { ...draft.definition.page, fontFamily: event.target.value as 'serif' | 'sans' } })}><option value="serif">Document serif</option><option value="sans">Modern sans</option></select></label>
            <label>Margins<input type="number" min={8} max={40} value={draft.definition.page.marginMm} onChange={(event) => patchDefinition({ page: { ...draft.definition.page, marginMm: Number(event.target.value) } })} /><span>mm</span></label>
            <input className="template-studio__description" value={draft.description} aria-label="Template description" placeholder="Template description" onChange={(event) => patchDraft({ description: event.target.value })} />
          </div>
          <main className="template-studio">
            <div className="template-studio__floating-tools" aria-label="Block tools">
              <button type="button" aria-label="Add block" onClick={addBlock}><Plus size={16} /></button>
              <span />
              <button type="button" aria-label="Move block up" disabled={selectedIndex <= 0} onClick={() => moveSelected(-1)}><ChevronUp size={15} /></button>
              <button type="button" aria-label="Move block down" disabled={selectedIndex < 0 || selectedIndex >= draft.definition.blocks.length - 1} onClick={() => moveSelected(1)}><ChevronDown size={15} /></button>
              <button type="button" aria-label="Delete block" disabled={selectedIndex < 0 || draft.definition.blocks.length <= 1} onClick={deleteSelected}><Trash2 size={15} /></button>
            </div>
            <div className="template-paper-wrap">
              <div className={`template-paper template-paper--${draft.definition.page.orientation}`} style={paperStyle(draft.definition)}>
                {draft.definition.blocks.map((item) => (
                  <div key={item.id} role="button" tabIndex={0} data-label={item.label} className={`template-paper__block${selectedBlockId === item.id ? ' is-selected' : ''}`} style={blockStyle(item)} onClick={() => setSelectedBlockId(item.id)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setSelectedBlockId(item.id); }}>
                    {item.kind === 'metadata' ? <span className="template-paper__meta-label">{item.label}</span> : null}
                    {item.binding === 'operative_clauses' ? <><span className="template-paper__number">1.</span> {blockPreview(item)}<div className="template-paper__subclause">(a) Joint training programmes;</div><div className="template-paper__subclause">(b) Common reporting standards.</div></> : item.binding === 'preambulatory_clauses' ? <><span className="template-paper__preamble">{blockPreview(item)}</span><br /><span className="template-paper__preamble">Recognizing the need for coordinated capacity building,</span></> : <span contentEditable={item.binding === 'static'} suppressContentEditableWarning onBlur={(event) => item.binding === 'static' && patchSelected({ staticText: event.currentTarget.textContent ?? '' })}>{blockPreview(item)}</span>}
                  </div>
                ))}
              </div>
            </div>
            {selected ? (
              <aside className="template-inspector" aria-label="Selected block settings">
                <div className="template-inspector__head"><div><span>Selected block</span><strong>{selected.label}</strong></div><code>{selected.id}</code></div>
                <label>Label<input value={selected.label} onChange={(event) => patchSelected({ label: event.target.value })} /></label>
                <div className="template-inspector__grid"><label>Block type<select value={selected.kind} onChange={(event) => patchSelected({ kind: event.target.value as DocumentTemplateBlock['kind'] })}>{BLOCK_KINDS.map((kind) => <option key={kind} value={kind}>{kind.replaceAll('_', ' ')}</option>)}</select></label><label>Content binding<select value={selected.binding} onChange={(event) => patchSelected({ binding: event.target.value as DocumentTemplateBlock['binding'] })}>{BINDINGS.map((binding) => <option key={binding} value={binding}>{binding.replaceAll('_', ' ')}</option>)}</select></label></div>
                {selected.binding === 'static' ? <label>Printed text<textarea value={selected.staticText} rows={3} onChange={(event) => patchSelected({ staticText: event.target.value })} /></label> : null}
                <label>Agent guidance<textarea value={selected.guidance} rows={4} onChange={(event) => patchSelected({ guidance: event.target.value })} /></label>
                <label className="template-inspector__check"><input type="checkbox" checked={selected.required} onChange={(event) => patchSelected({ required: event.target.checked })} />Required content</label>
                <div className="template-inspector__rule" />
                <div className="template-inspector__grid"><label>Alignment<select value={selected.style.align} onChange={(event) => patchSelectedStyle({ align: event.target.value as DocumentTemplateBlock['style']['align'] })}><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option><option value="justify">Justify</option></select></label><label>Size<select value={selected.style.fontSize} onChange={(event) => patchSelectedStyle({ fontSize: event.target.value as DocumentTemplateBlock['style']['fontSize'] })}>{['xs', 'sm', 'md', 'lg', 'xl'].map((size) => <option key={size} value={size}>{size.toUpperCase()}</option>)}</select></label><label>Weight<select value={selected.style.weight} onChange={(event) => patchSelectedStyle({ weight: event.target.value as DocumentTemplateBlock['style']['weight'] })}><option value="regular">Regular</option><option value="medium">Medium</option><option value="bold">Bold</option></select></label><label>Spacing<select value={selected.style.spacingAfter} onChange={(event) => patchSelectedStyle({ spacingAfter: event.target.value as DocumentTemplateBlock['style']['spacingAfter'] })}>{['none', 'xs', 'sm', 'md', 'lg'].map((space) => <option key={space} value={space}>{space.toUpperCase()}</option>)}</select></label></div>
                <div className="template-inspector__toggles"><label><input type="checkbox" checked={selected.style.italic} onChange={(event) => patchSelectedStyle({ italic: event.target.checked })} />Italic</label><label><input type="checkbox" checked={selected.style.uppercase} onChange={(event) => patchSelectedStyle({ uppercase: event.target.checked })} />Uppercase</label><label><input type="checkbox" checked={selected.style.dividerAfter} onChange={(event) => patchSelectedStyle({ dividerAfter: event.target.checked })} />Divider</label></div>
              </aside>
            ) : <aside className="template-inspector template-inspector--empty"><LayoutTemplate size={22} /><strong>Select a block</strong><span>Formatting and agent guidance appear here.</span></aside>}
          </main>
          {notice ? <div className="template-studio__notice" role="status">{notice}</div> : null}
        </>
      )}
    </div>
  );
}
