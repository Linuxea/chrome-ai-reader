/**
 * Quick commands — the "/"-invoked prompts, stored as the `quickCommands`
 * setting (storage.sync, via platform/settings) so they follow the account.
 * Controlled CRUD replacing the legacy innerHTML editor: validation
 * (non-empty, no whitespace or "/", no duplicate names) is the same, and an
 * import that rewrites the list lands here via the settings subscription
 * (no direct coupling to the Data section).
 *
 * The whole list is ONE sync item: a list over sync's per-item limit is
 * refused before it is written, with a message that says so. (Chrome's raw
 * quota error would otherwise follow a "saved" toast — writes used to be
 * fire-and-forget.)
 */
import { useCallback, useEffect, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { t } from '@/shared/i18n.js';
import {
  onSettingsChange,
  readStoredSettings,
  removeSettings,
  syncItemBytes,
  writeSettings,
  SYNC_MAX_ITEM_BYTES,
  type QuickCommand,
} from '@/platform/settings';
import { useSettingsStore } from '../settings-store';
import { SectionCard } from '../components/SectionCard';

interface EditorState {
  /** -1 = creating a new command, >= 0 = editing that index. */
  index: number;
  name: string;
  prompt: string;
}

export function QuickCommandsSection() {
  useSettingsStore(s => s.lang);
  const pushStatus = useSettingsStore(s => s.pushStatus);
  const [commands, setCommands] = useState<QuickCommand[]>([]);
  const [editor, setEditor] = useState<EditorState | null>(null);

  const reload = useCallback(() => {
    void readStoredSettings(['quickCommands']).then(({ quickCommands }) => {
      setCommands(Array.isArray(quickCommands) ? quickCommands : []);
    });
  }, []);

  useEffect(() => {
    reload();
    // Imports (and other tabs) rewrite the list in storage — follow along.
    return onSettingsChange(['quickCommands'], reload);
  }, [reload]);

  /** Persist the list. Resolves false when it was refused — a status says why. */
  const save = async (next: QuickCommand[]): Promise<boolean> => {
    const bytes = syncItemBytes('quickCommands', next);
    if (bytes > SYNC_MAX_ITEM_BYTES) {
      pushStatus(t('status.commandTooLarge', { bytes, max: SYNC_MAX_ITEM_BYTES }), 'error');
      return false;
    }
    try {
      // Never store an empty list: the key is removed, like an emptied text field.
      if (next.length === 0) await removeSettings(['quickCommands']);
      else await writeSettings({ quickCommands: next });
      return true;
    } catch (err) {
      pushStatus(`${t('status.saveFailed')}${err instanceof Error ? `：${err.message}` : ''}`, 'error');
      return false;
    }
  };

  const saveEditor = async () => {
    if (!editor) return;
    const name = editor.name.trim();
    const prompt = editor.prompt.trim();
    if (!name || !prompt) {
      pushStatus(t('status.commandEmpty'), 'error');
      return;
    }
    if (/[\s/]/.test(name)) {
      pushStatus(t('status.commandInvalid'), 'error');
      return;
    }
    if (commands.some((c, i) => c.name === name && i !== editor.index)) {
      pushStatus(t('status.commandDuplicate'), 'error');
      return;
    }
    const next = [...commands];
    if (editor.index === -1) next.push({ name, prompt });
    else next[editor.index] = { name, prompt };
    if (!(await save(next))) return;
    setCommands(next);
    setEditor(null);
    pushStatus(t('status.commandSaved'), 'success');
  };

  const remove = async (index: number) => {
    const next = commands.filter((_, i) => i !== index);
    if (!(await save(next))) return;
    setCommands(next);
    setEditor(null);
    pushStatus(t('status.commandDeleted'), 'success');
  };

  // A legacy local copy that could not be moved to sync (over the limit) is
  // still listed — say why it is not following the account.
  const tooLarge = commands.length > 0 && syncItemBytes('quickCommands', commands) > SYNC_MAX_ITEM_BYTES;

  return (
    <SectionCard title={t('settings.commands')}>
      <p
        className="field-hint"
        dangerouslySetInnerHTML={{ __html: t('settings.commands.hint') }}
      />
      {tooLarge && (
        <p className="field-warning">
          {t('settings.commands.tooLargeHint', {
            bytes: syncItemBytes('quickCommands', commands),
            max: SYNC_MAX_ITEM_BYTES,
          })}
        </p>
      )}

      <div className="quick-commands-list">
        {commands.length === 0 && !editor && (
          <p className="quick-commands-empty">{t('settings.commands.empty')}</p>
        )}
        {commands.map((cmd, idx) =>
          editor?.index === idx ? (
            <CommandEditor
              key={`edit-${idx}`}
              editor={editor}
              setEditor={setEditor}
              onSave={saveEditor}
            />
          ) : (
            <div className="quick-command-item" key={cmd.name}>
              <div className="quick-command-info">
                <div className="quick-command-name">/{cmd.name}</div>
                <div className="quick-command-preview">
                  {cmd.prompt.length > 50 ? `${cmd.prompt.slice(0, 50)}...` : cmd.prompt}
                </div>
              </div>
              <button
                type="button"
                className="icon-btn"
                title={t('settings.commands.edit')}
                onClick={() => setEditor({ index: idx, name: cmd.name, prompt: cmd.prompt })}
              >
                <Pencil size={14} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t('settings.commands.delete')}
                onClick={() => void remove(idx)}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ),
        )}
        {editor?.index === -1 && (
          <CommandEditor editor={editor} setEditor={setEditor} onSave={saveEditor} />
        )}
      </div>

      <button
        type="button"
        className="add-command-btn"
        onClick={() => setEditor({ index: -1, name: '', prompt: '' })}
      >
        <Plus size={14} />
        {t('settings.commands.add')}
      </button>
    </SectionCard>
  );
}

function CommandEditor({
  editor,
  setEditor,
  onSave,
}: {
  editor: EditorState;
  setEditor: (e: EditorState | null) => void;
  onSave: () => void;
}) {
  return (
    <div className="quick-command-item edit">
      <input
        className="field-input edit-name"
        type="text"
        value={editor.name}
        placeholder={t('settings.commands.name.ph')}
        onChange={e => setEditor({ ...editor, name: e.target.value })}
        autoFocus
      />
      <textarea
        className="field-input edit-prompt"
        rows={3}
        value={editor.prompt}
        placeholder={t('settings.commands.prompt.ph')}
        onChange={e => setEditor({ ...editor, prompt: e.target.value })}
      />
      <div className="quick-command-edit-actions">
        <button type="button" className="refresh-btn" onClick={() => setEditor(null)}>
          {t('settings.commands.cancel')}
        </button>
        <button type="button" className="refresh-btn primary" onClick={onSave}>
          {t('settings.commands.save')}
        </button>
      </div>
    </div>
  );
}
