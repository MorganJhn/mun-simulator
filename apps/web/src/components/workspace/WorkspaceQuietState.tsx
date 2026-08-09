import type { ReactNode } from 'react';

export type WorkspaceQuietStateProps = {
  icon: ReactNode;
  title: string;
  description: string;
  trigger: string;
};

/** A restrained no-data state for live conference resources. */
export function WorkspaceQuietState({ icon, title, description, trigger }: WorkspaceQuietStateProps) {
  return (
    <section className="workspace-quiet-state" aria-label={title}>
      <div className="workspace-quiet-state__track" aria-hidden="true"><i /><i /><i /></div>
      <div className="workspace-quiet-state__body">
        <span className="workspace-quiet-state__icon" aria-hidden="true">{icon}</span>
        <div>
          <span className="workspace-quiet-state__status">Activity-dependent surface</span>
          <h3>{title}</h3>
          <p>{description}</p>
        </div>
      </div>
      <dl className="workspace-quiet-state__facts">
        <div><dt>Appears when</dt><dd>{trigger}</dd></div>
        <div><dt>Update source</dt><dd><span className="workspace-quiet-state__live" />Committed events</dd></div>
      </dl>
    </section>
  );
}
