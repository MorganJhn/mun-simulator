import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { Eye, Printer, Users } from 'lucide-react';
import type { CommitteeDocumentRevisionView, Delegate, DocumentContributionView, DocumentTemplateBlock, RunDocumentTemplateSnapshot } from '../types.js';
import '../styles/document-reader.css';

export type PrintDocumentViewerProps = {
  revision: CommitteeDocumentRevisionView;
  template: RunDocumentTemplateSnapshot | undefined;
  contributions: DocumentContributionView[];
  delegates: Delegate[];
  ownerDelegateId: string | null;
};

const palette = ['#35647f', '#915047', '#477452', '#a37b20', '#70588c', '#8a5c32', '#3f7775'];

function blockCss(block: DocumentTemplateBlock): CSSProperties {
  const sizes = { xs: 10.5, sm: 12, md: 14, lg: 18, xl: 24 };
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
    borderBottom: block.style.dividerAfter ? '1px solid #32332e' : undefined,
  };
}

export function PrintDocumentViewer({ revision, template, contributions, delegates, ownerDelegateId }: PrintDocumentViewerProps) {
  const [showContributions, setShowContributions] = useState(true);
  const contributionByTarget = useMemo(() => {
    const map = new Map<string, DocumentContributionView>();
    for (const item of contributions) if (item.targetId) map.set(item.targetId, item);
    return map;
  }, [contributions]);
  const valueByBlock = useMemo(() => new Map((revision.structuredContent?.blocks ?? []).map((item) => [item.blockId, item])), [revision.structuredContent]);
  const owner = ownerDelegateId ? delegates.find((item) => item.id === ownerDelegateId) : undefined;
  const definition = template?.definition;
  if (!definition) return null;

  const contributor = (targetId: string | null) => {
    const contribution = targetId ? contributionByTarget.get(targetId) : undefined;
    const delegateId = contribution?.authorDelegateId ?? ownerDelegateId;
    const delegate = delegateId ? delegates.find((item) => item.id === delegateId) : undefined;
    const index = Math.max(0, delegates.findIndex((item) => item.id === delegateId));
    return { country: delegate?.country ?? owner?.country ?? 'Initial author', revision: contribution?.committedRevision, color: palette[index % palette.length] };
  };

  const marker = (targetId: string | null): ReactNode => {
    if (!showContributions) return null;
    const author = contributor(targetId);
    return <aside className="print-document__author" style={{ '--author-color': author.color } as CSSProperties}><strong>{author.country}</strong><span>{author.revision === null || author.revision === undefined ? 'Initial draft' : `Revision ${author.revision}`}</span></aside>;
  };

  return (
    <section className={`document-reader${showContributions ? ' is-showing-contributions' : ''}`}>
      <div className="document-reader__toolbar">
        <div><span>Print preview</span><strong>{template.templateName}</strong><small>Snapshot v{template.templateVersion} · {template.definitionHash.slice(0, 9)}</small></div>
        <div className="document-reader__actions">
          <button type="button" className={showContributions ? 'is-active' : ''} aria-pressed={showContributions} onClick={() => setShowContributions((value) => !value)}>{showContributions ? <Users size={14} /> : <Eye size={14} />}Contributions</button>
          <button type="button" onClick={() => window.print()}><Printer size={14} />Print</button>
        </div>
      </div>
      <div className="document-reader__canvas">
        <article className={`print-document print-document--${definition.page.orientation}`} style={{ '--document-font': definition.page.fontFamily === 'serif' ? 'Georgia, Cambria, serif' : 'Inter, ui-sans-serif, sans-serif', '--document-line': definition.page.lineHeight, '--document-margin': `${definition.page.marginMm * 1.62}px` } as CSSProperties}>
          {definition.blocks.map((block) => {
            const value = valueByBlock.get(block.id);
            if (block.binding === 'preambulatory_clauses' || block.binding === 'operative_clauses') {
              const fallback = block.binding === 'preambulatory_clauses' ? revision.content.preambulatoryClauses : revision.content.operativeClauses;
              const clauses = value?.clauses.length ? value.clauses : fallback;
              if (clauses.length === 0 && !block.required) return null;
              return (
                <section key={block.id} className="print-document__section" style={blockCss(block)}>
                  {clauses.length === 0 ? <div className="print-document__empty">{block.placeholder}</div> : clauses.map((clause, index) => {
                    const author = contributor(clause.id);
                    return (
                      <div key={clause.id} className="print-document__line" style={{ '--author-color': author.color } as CSSProperties}>
                        <div className="print-document__line-content">
                          {block.binding === 'operative_clauses' ? <span className="print-document__number">{index + 1}.</span> : null}
                          <span>{clause.text}</span>
                          {clause.subclauses.map((subclause, subIndex) => <div key={subclause.id} className="print-document__subclause"><span>({String.fromCharCode(97 + subIndex)})</span>{subclause.text}{marker(subclause.id)}</div>)}
                        </div>
                        {marker(clause.id)}
                      </div>
                    );
                  })}
                </section>
              );
            }
            const text = value?.text || (block.binding === 'static' ? block.staticText : block.binding === 'title' ? revision.content.title : block.binding === 'topic' ? revision.content.topic : block.placeholder);
            if (!text && !block.required) return null;
            const targetId = block.binding === 'title' ? 'title' : block.binding === 'topic' ? 'topic' : null;
            return (
              <div key={block.id} className={`print-document__block print-document__block--${block.kind}`} style={blockCss(block)}>
                <div className="print-document__block-content">{block.kind === 'metadata' ? <span className="print-document__meta-label">{block.label}</span> : null}<span>{text || block.placeholder}</span></div>
                {block.binding === 'title' || block.binding === 'topic' ? marker(targetId) : null}
              </div>
            );
          })}
          <footer className="print-document__footer"><span>Revision {revision.revision}</span><span>{template.templateName} · snapshot v{template.templateVersion}</span></footer>
        </article>
      </div>
    </section>
  );
}
