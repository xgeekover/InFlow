import { useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { Textarea } from '@/components/ui/input.tsx';
import { Dialog, Field } from '@/components/ui/misc.tsx';
import { useLocale } from '@/i18n/index.tsx';
import { call } from '@/lib/api.ts';
import { useErrorText, useSave } from '@/lib/queries.ts';
import { leave, type OpenKind, show, toast } from '@/lib/store.ts';
import type { GraphType } from '../../../shared/model.ts';
import { autoLayout } from './layout.ts';

export function AiDraft({ type, kind, onClose }: { type: GraphType; kind: OpenKind; onClose: () => void }) {
  const { t, lang } = useLocale();
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const save = useSave();
  const errorText = useErrorText();
  const make = async () => {
    setBusy(true);
    try {
      const { flow } = await call('ai.draft', { type, prompt, language: lang });
      // Saved as a new one: a draft never replaces the user's own work and is not run by itself.
      await save.mutateAsync({ kind, value: { ...flow, graph: autoLayout(flow.graph) }, quiet: true });
      onClose();
      leave(() => show(kind, flow.id));
    } catch (e) {
      toast('bad', errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={t.designer.ai}
      footer={
        <>
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button variant="primary" disabled={busy || prompt.trim() === ''} onClick={() => void make()}>
            {busy ? t.designer.aiWorking : t.designer.aiMake}
          </Button>
        </>
      }
    >
      <Field label={t.designer.aiPrompt} hint={t.designer.aiHint}>
        {(id) => (
          <Textarea
            id={id}
            rows={6}
            maxLength={4000}
            className="font-sans text-sm"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        )}
      </Field>
    </Dialog>
  );
}
