import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from 'react';

export type CheckboxProps = InputHTMLAttributes<HTMLInputElement> & {
  label?: ReactNode | undefined;
};

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox({ label, className, id, ...rest }, ref) {
  const autoId = useId();
  const controlId = id ?? autoId;
  if (label === undefined) {
    return <input ref={ref} id={controlId} type="checkbox" className={`ui-checkbox ${className ?? ''}`.trim()} {...rest} />;
  }
  return (
    <label className="ui-checkbox-row" htmlFor={controlId}>
      <input ref={ref} id={controlId} type="checkbox" className="ui-checkbox" {...rest} />
      <span className="ui-checkbox-row__label">{label}</span>
    </label>
  );
});

export type RadioGroupProps<T extends string> = {
  name: string;
  value: T | undefined;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: ReactNode; description?: ReactNode | undefined }>;
  ariaLabel?: string | undefined;
};

export function RadioGroup<T extends string>({ name, value, onChange, options, ariaLabel }: RadioGroupProps<T>) {
  return (
    <div className="ui-radio-group" role="radiogroup" aria-label={ariaLabel}>
      {options.map((option) => (
        <label key={option.value} className="ui-radio-row">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
            className="ui-radio"
          />
          <span className="ui-radio-row__body">
            <span className="ui-radio-row__label">{option.label}</span>
            {option.description ? <span className="ui-radio-row__description">{option.description}</span> : null}
          </span>
        </label>
      ))}
    </div>
  );
}

export type SwitchProps = InputHTMLAttributes<HTMLInputElement> & {
  label?: ReactNode | undefined;
};

export const Switch = forwardRef<HTMLInputElement, SwitchProps>(function Switch({ label, className: _className, id, ...rest }, ref) {
  const autoId = useId();
  const controlId = id ?? autoId;
  return (
    <label className="ui-switch-row" htmlFor={controlId}>
      <span className="ui-switch" data-on={rest.checked ? 'true' : 'false'}>
        <input ref={ref} id={controlId} type="checkbox" role="switch" className="ui-switch__input" {...rest} />
        <span className="ui-switch__track" aria-hidden="true"><span className="ui-switch__thumb" /></span>
      </span>
      {label ? <span className="ui-switch-row__label">{label}</span> : null}
    </label>
  );
});
