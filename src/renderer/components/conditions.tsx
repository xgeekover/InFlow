import { Plus, X } from 'lucide-react';
import { useLocale } from '@/i18n/index.tsx';
import { type Assertion, COMPARATORS, type Condition, type ConditionGroup } from '../../shared/model.ts';
import { Button } from './ui/button.tsx';
import { Input } from './ui/input.tsx';
import { Select } from './ui/select.tsx';

const NO_RIGHT = new Set(['exists', 'notExists']);

function Row<C extends Condition>({
  value,
  onChange,
  onRemove,
  named,
  placeholder,
}: {
  value: C;
  onChange: (c: C) => void;
  onRemove: () => void;
  named?: boolean;
  placeholder?: string;
}) {
  const { t } = useLocale();
  return (
    <div className="grid grid-cols-[1fr_auto] gap-1.5 rounded-md bg-muted/60 p-1.5">
      <div className="grid grid-cols-[1.3fr_1fr] gap-1.5">
        <Input
          aria-label={t.form.left}
          placeholder={placeholder ?? 'payload.status'}
          value={value.left}
          onChange={(e) => onChange({ ...value, left: e.target.value })}
          className="font-mono text-xs"
        />
        <Select
          aria-label={t.form.compare}
          value={value.op}
          onChange={(op) => onChange({ ...value, op: op as Condition['op'] })}
          options={COMPARATORS.map((c) => ({ value: c, label: t.op[c] }))}
        />
        {!NO_RIGHT.has(value.op) && (
          <Input
            aria-label={t.form.right}
            placeholder={t.form.right}
            value={value.right}
            onChange={(e) => onChange({ ...value, right: e.target.value })}
            className="font-mono text-xs"
          />
        )}
        {named && (
          <Input
            aria-label={t.form.assertionName}
            placeholder={t.form.assertionName}
            value={(value as unknown as Assertion).name}
            onChange={(e) => onChange({ ...value, name: e.target.value })}
          />
        )}
      </div>
      <Button size="iconSm" variant="ghost" aria-label={t.common.remove} onClick={onRemove}>
        <X />
      </Button>
    </div>
  );
}

export function Assertions({ value, onChange }: { value: Assertion[]; onChange: (v: Assertion[]) => void }) {
  const { t } = useLocale();
  return (
    <div className="grid gap-1.5">
      {value.map((a, i) => (
        <Row
          key={i}
          named
          value={a}
          onChange={(x) => onChange(value.with(i, x))}
          onRemove={() => onChange(value.toSpliced(i, 1))}
        />
      ))}
      <Button
        size="sm"
        variant="ghost"
        className="justify-self-start"
        onClick={() => onChange([...value, { left: '', op: 'eq', right: '', name: '' }])}
      >
        <Plus />
        {t.form.addAssertion}
      </Button>
    </div>
  );
}

export function Conditions({
  value,
  onChange,
  placeholder,
}: {
  value: ConditionGroup;
  onChange: (v: ConditionGroup) => void;
  placeholder?: string;
}) {
  const { t } = useLocale();
  const { items } = value;
  return (
    <div className="grid gap-1.5">
      {items.length > 1 && (
        <Select
          aria-label={t.form.where}
          value={value.all ? 'all' : 'any'}
          onChange={(v) => onChange({ ...value, all: v === 'all' })}
          options={[
            { value: 'all', label: t.form.matchAll },
            { value: 'any', label: t.form.matchAny },
          ]}
        />
      )}
      {items.map((c, i) => (
        <Row
          key={i}
          value={c}
          placeholder={placeholder}
          onChange={(x) => onChange({ ...value, items: items.with(i, x) })}
          onRemove={() => onChange({ ...value, items: items.toSpliced(i, 1) })}
        />
      ))}
      <Button
        size="sm"
        variant="ghost"
        className="justify-self-start"
        onClick={() => onChange({ ...value, items: [...items, { left: '', op: 'eq', right: '' }] })}
      >
        <Plus />
        {t.form.addCondition}
      </Button>
    </div>
  );
}
