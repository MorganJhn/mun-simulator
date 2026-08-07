import { forwardRef, useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';

/** Field wrapper: label + control + optional hint/error, error linked via aria. */
export function Field({ label, htmlFor, hint, error, required, children }: {
  label: ReactNode;
  htmlFor: string;
  hint?: ReactNode | undefined;
  error?: ReactNode | undefined;
  required?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <div className="ui-field">
      <label className="ui-field__label" htmlFor={htmlFor}>
        {label}
        {required ? <span className="ui-field__required" aria-hidden="true"> *</span> : null}
      </label>
      {children}
      {error ? (
        <p className="ui-field__error" id={`${htmlFor}-error`} role="alert">{error}</p>
      ) : hint ? (
        <p className="ui-field__hint" id={`${htmlFor}-hint`}>{hint}</p>
      ) : null}
    </div>
  );
}

export type InputProps = InputHTMLAttributes<HTMLInputElement> & {
  invalid?: boolean | undefined;
  describedBy?: string | undefined;
};

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ invalid, describedBy, className, ...rest }, ref) {
  const classes = ['ui-input', invalid ? 'ui-input--invalid' : '', className ?? ''].filter(Boolean).join(' ');
  return <input ref={ref} className={classes} aria-invalid={invalid || undefined} aria-describedby={describedBy} {...rest} />;
});

export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
  invalid?: boolean | undefined;
  describedBy?: string | undefined;
};

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({ invalid, describedBy, className, ...rest }, ref) {
  const classes = ['ui-textarea', invalid ? 'ui-input--invalid' : '', className ?? ''].filter(Boolean).join(' ');
  return <textarea ref={ref} className={classes} aria-invalid={invalid || undefined} aria-describedby={describedBy} {...rest} />;
});

export type SelectProps = SelectHTMLAttributes<HTMLSelectElement> & {
  invalid?: boolean | undefined;
  describedBy?: string | undefined;
};

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select({ invalid, describedBy, className, children, ...rest }, ref) {
  const classes = ['ui-select', invalid ? 'ui-input--invalid' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <select ref={ref} className={classes} aria-invalid={invalid || undefined} aria-describedby={describedBy} {...rest}>
      {children}
    </select>
  );
});

/** Convenience: labelled input group in one call (label + control + error). */
export function LabelledInput({ label, error, required, inputProps, selectProps, textareaProps }: {
  label: ReactNode;
  error?: ReactNode | undefined;
  required?: boolean | undefined;
  inputProps?: InputProps | undefined;
  selectProps?: SelectProps | undefined;
  textareaProps?: TextareaProps | undefined;
}) {
  const id = useId();
  const describedBy = error ? `${id}-error` : undefined;
  return (
    <Field label={label} htmlFor={id} error={error} required={required}>
      {inputProps ? <Input id={id} invalid={Boolean(error)} describedBy={describedBy} {...inputProps} /> : null}
      {selectProps ? <Select id={id} invalid={Boolean(error)} describedBy={describedBy} {...selectProps} /> : null}
      {textareaProps ? <Textarea id={id} invalid={Boolean(error)} describedBy={describedBy} {...textareaProps} /> : null}
    </Field>
  );
}
