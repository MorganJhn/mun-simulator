import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'outline' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg' | 'icon' | 'icon-sm';

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant | undefined;
  size?: ButtonSize | undefined;
  /** Show an inline loading spinner and disable the button. */
  loading?: boolean | undefined;
  /** Optional leading icon (rendered before the label). */
  icon?: ReactNode | undefined;
};

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: 'ui-button--primary',
  secondary: 'ui-button--secondary',
  ghost: 'ui-button--ghost',
  outline: 'ui-button--outline',
  danger: 'ui-button--danger',
};

const SIZE_CLASS: Record<ButtonSize, string> = {
  sm: 'ui-button--sm',
  md: 'ui-button--md',
  lg: 'ui-button--lg',
  icon: 'ui-button--icon',
  'icon-sm': 'ui-button--icon-sm',
};

/**
 * Source-owned button (ui-revamp §5.2): one control language for the revised
 * workspace surfaces. Legacy `.btn` styles remain for pre-migration routes.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'primary', size = 'md', loading = false, icon, className, children, disabled, type = 'button', ...rest },
  ref,
) {
  const classes = ['ui-button', VARIANT_CLASS[variant], SIZE_CLASS[size], className ?? ''].filter(Boolean).join(' ');
  return (
    <button ref={ref} type={type} className={classes} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading ? <Loader2 size={size === 'sm' ? 13 : size === 'icon-sm' ? 13 : 15} className="ui-button__spinner" aria-hidden="true" /> : null}
      {icon && !loading ? <span className="ui-button__icon" aria-hidden="true">{icon}</span> : null}
      {children}
    </button>
  );
});

export type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  size?: 'sm' | 'md' | 'lg' | undefined;
  variant?: ButtonVariant | undefined;
};

/** Icon-only button with an accessible name; same language as Button. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, size = 'md', variant = 'ghost', className, type = 'button', ...rest },
  ref,
) {
  const classes = ['ui-button', VARIANT_CLASS[variant], `ui-button--icon${size === 'sm' ? '-sm' : size === 'lg' ? '' : ''}`, className ?? ''].filter(Boolean).join(' ');
  return <button ref={ref} type={type} className={classes} aria-label={label} {...rest} />;
});
