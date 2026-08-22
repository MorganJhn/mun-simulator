/**
 * §28 Workstream W: canonical settings DTOs.
 *
 * SettingView is the network response shape for the settings surface
 * (GET /api/v1/settings and runtime settings views). It lives HERE so the
 * application layer and the operator console can never drift: the
 * application re-exports it, the web console imports it from contracts.
 */
export type SettingView = {
  id: string;
  title: string;
  description: string;
  kind: 'secret' | 'string' | 'integer' | 'boolean' | 'select';
  secret: boolean;
  section: string;
  source: 'environment' | 'settings' | 'none';
  configured: boolean;
  updatedAt?: string;
  value?: string;
  options?: Array<{ value: string; label: string }>;
};
