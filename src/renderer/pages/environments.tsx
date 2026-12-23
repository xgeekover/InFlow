import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { ConfirmRemove } from '@/components/confirm.tsx';
import { KeyValues } from '@/components/key-values.tsx';
import { DetailHeader, ListItem, MasterDetail } from '@/components/master-detail.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input } from '@/components/ui/input.tsx';
import { Badge, Columns, Empty, Field, PageBody, Section } from '@/components/ui/misc.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { type Defs, useDefinitions } from '@/lib/definitions.ts';
import { useDraft } from '@/lib/draft.ts';
import { useSave } from '@/lib/queries.ts';
import { leave } from '@/lib/store.ts';
import { cn, newId } from '@/lib/utils.ts';
import { bindingOf } from '../../core/mode.ts';
import { Environment, MODES } from '../../shared/model.ts';

export function EnvironmentsPage() {
  const { t } = useLocale();
  const defs = useDefinitions();
  const save = useSave();
  const [picked, setPicked] = useState<string | null>(null);
  const current = defs.environments.find((e) => e.id === picked) ?? defs.environments[0];
  return (
    <MasterDetail
      title={t.environments.title}
      actions={
        <Button
          size="icon"
          variant="ghost"
          aria-label={t.environments.create}
          title={t.environments.create}
          onClick={() =>
            leave(async () => {
              const e = Environment.parse({ id: newId(), name: t.environments.create, mode: 'simulation' });
              await save.mutateAsync({ kind: 'environments', value: e, quiet: true });
              setPicked(e.id);
            })
          }
        >
          <Plus />
        </Button>
      }
      list={defs.environments.map((e) => (
        <ListItem key={e.id} active={e.id === current?.id} onClick={() => leave(() => setPicked(e.id))}>
          <span className="min-w-0 flex-1 truncate">{e.name}</span>
          <Badge tone="primary" className="font-mono">
            {t.mode[e.mode]}
          </Badge>
        </ListItem>
      ))}
    >
      {current ? (
        <EnvironmentForm key={current.id} saved={current} defs={defs} />
      ) : (
        <Empty>{t.environments.choose}</Empty>
      )}
    </MasterDetail>
  );
}

function EnvironmentForm({ saved, defs }: { saved: Environment; defs: Defs }) {
  const { t } = useLocale();
  const { draft, setDraft, dirty } = useDraft(saved);
  const [removing, setRemoving] = useState(false);
  const save = useSave();
  if (!draft) return null;
  return (
    <>
      <DetailHeader title={saved.name} dirty={dirty} unsavedLabel={t.common.unsaved}>
        <Button size="icon" variant="danger" aria-label={t.common.remove} onClick={() => setRemoving(true)}>
          <Trash2 />
        </Button>
        <Button
          variant="primary"
          disabled={!dirty || !draft.name.trim()}
          onClick={() => save.mutate({ kind: 'environments', value: draft })}
        >
          {t.common.save}
        </Button>
      </DetailHeader>
      <PageBody>
        <Section panel title={t.common.basics}>
          <Field label={t.common.name}>
            {(id) => (
              <Input
                id={id}
                value={draft.name}
                maxLength={120}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            )}
          </Field>
          <div
            role="radiogroup"
            aria-label={t.environments.mode}
            className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2"
          >
            {MODES.map((m) => (
              // biome-ignore lint/a11y/useSemanticElements: a card with two lines of text, announced as a radio button
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={draft.mode === m}
                onClick={() => setDraft({ ...draft, mode: m })}
                className={cn(
                  'rounded-md border bg-surface p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  draft.mode === m ? 'border-primary bg-primary/8' : 'hover:bg-muted',
                )}
              >
                <div className="font-semibold">{t.mode[m]}</div>
                <div className="text-muted-foreground text-xs">{t.mode[`${m}Help`]}</div>
              </button>
            ))}
          </div>
        </Section>
        <Columns>
          <Section panel title={t.environments.bindings}>
            {defs.systems.length === 0 && <p className="text-muted-foreground text-sm">{t.environments.noSystems}</p>}
            <div className="grid gap-1">
              {defs.systems.map((s) => {
                const binding = bindingOf(draft, s.id);
                const channels = defs.channels.filter((c) => c.systemId === s.id);
                const missing = channels.filter((c) => !(binding === 'real' ? c.realConfig : c.virtualConfig));
                return (
                  <div
                    key={s.id}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border bg-surface px-3 py-2"
                  >
                    <div className="min-w-0 flex-[1_1_10rem]">
                      <span className="font-medium">{s.name}</span>{' '}
                      <span className="text-muted-foreground text-xs">{channels.map((c) => c.name).join(', ')}</span>
                      {missing.length > 0 && (
                        <p className="text-warn text-xs">
                          {missing.map((c) => c.name).join(', ')}:{' '}
                          {binding === 'real' ? t.systems.noReal : t.systems.noVirtual}
                        </p>
                      )}
                    </div>
                    <div
                      role="radiogroup"
                      aria-label={s.name}
                      className="flex shrink-0 overflow-hidden rounded-md border"
                    >
                      {(['real', 'virtual'] as const).map((b) => (
                        // biome-ignore lint/a11y/useSemanticElements: a two-way switch, announced as radio buttons
                        <button
                          key={b}
                          type="button"
                          role="radio"
                          aria-checked={binding === b}
                          disabled={draft.mode !== 'hybrid'}
                          onClick={() => setDraft({ ...draft, bindings: { ...draft.bindings, [s.id]: b } })}
                          className={cn(
                            'whitespace-nowrap px-3 py-1 text-xs outline-none focus-visible:underline',
                            binding === b ? 'bg-primary font-medium text-primary-foreground' : 'hover:bg-muted',
                            draft.mode !== 'hybrid' && 'opacity-60',
                          )}
                        >
                          {b === 'real' ? t.mode.useReal : t.mode.useVirtual}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </Section>
          <Section panel title={t.environments.variables}>
            <p className="text-muted-foreground text-xs">{t.environments.variablesHelp}</p>
            <KeyValues value={draft.variables} onChange={(variables) => setDraft({ ...draft, variables })} />
          </Section>
        </Columns>
      </PageBody>
      <ConfirmRemove
        open={removing}
        onClose={() => setRemoving(false)}
        kind="environments"
        id={saved.id}
        name={saved.name}
      />
    </>
  );
}
