import { useState } from 'react';
import { MessageSquare, Pencil, Trash2, X } from 'lucide-react';
import { ANSWER_LENGTH_LABELS } from '../core/characterPrompt';
import type { Character } from '../core/types';
import { CharacterAvatar } from './CharacterAvatar';

interface CharacterInspectModalProps {
  character: Character | null;
  onClose: () => void;
  onEdit: (char: Character) => void;
  onDelete: (char: Character) => Promise<void> | void;
  onChatWith: (char: Character) => void;
}

export function CharacterInspectModal({
  character,
  onClose,
  onEdit,
  onDelete,
  onChatWith,
}: CharacterInspectModalProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (!character) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="inspect-char-title"
    >
      <div className="w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800">
          <div className="flex items-center gap-3 min-w-0">
            <CharacterAvatar
              name={character.name}
              avatarUrl={character.avatar_url}
              size="md"
            />
            <div className="min-w-0">
              <h2
                id="inspect-char-title"
                className="text-lg font-display font-semibold text-slate-100 truncate"
              >
                {character.name}
              </h2>
              <p className="text-xs text-slate-400 truncate">
                Created by {character.creator_username} · {character.gender} ·{' '}
                {ANSWER_LENGTH_LABELS[character.answer_length]}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setConfirmDelete(false);
              onClose();
            }}
            aria-label="Close character details"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto px-6 py-5 space-y-5 text-sm">
          {/* Provenance & Metadata */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-4 rounded-lg bg-slate-950 border border-slate-800 text-xs">
            <div>
              <span className="text-slate-500 block">Creator Username</span>
              <span className="text-slate-200 font-medium">
                {character.creator_username}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">Creator User ID</span>
              <span className="font-mono text-slate-300 break-all">
                {character.creator_user_id}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">Discord Server (Guild)</span>
              <span className="font-mono text-slate-300">
                {character.guild_id || 'Global / Web Studio'}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block">Created / Content Rating</span>
              <span className="text-slate-200 tabular-nums">
                {new Date(character.created_at).toLocaleString()} ·{' '}
                {character.nsfw_enabled ? 'Mature / NSFW' : 'SFW'}
              </span>
            </div>
          </div>

          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold text-slate-400">Personality Traits</h3>
            <p className="text-slate-200">{character.personality_traits.join(', ')}</p>
          </div>

          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold text-slate-400">Appearance</h3>
            <p className="text-slate-200 whitespace-pre-wrap">{character.appearance}</p>
          </div>

          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold text-slate-400">Backstory &amp; Lore</h3>
            <p className="text-slate-200 whitespace-pre-wrap leading-relaxed">
              {character.backstory}
            </p>
          </div>

          {character.speaking_style && (
            <div className="space-y-1.5">
              <h3 className="text-xs font-semibold text-slate-400">Speaking Style</h3>
              <p className="text-slate-200 whitespace-pre-wrap">
                {character.speaking_style}
              </p>
            </div>
          )}

          {character.example_dialogue && (
            <div className="space-y-1.5">
              <h3 className="text-xs font-semibold text-slate-400">Example Dialogue</h3>
              <pre className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-300 whitespace-pre-wrap">
                {character.example_dialogue}
              </pre>
            </div>
          )}

          {character.custom_instructions && (
            <div className="space-y-1.5">
              <h3 className="text-xs font-semibold text-slate-400">Custom Instructions</h3>
              <p className="text-slate-200 whitespace-pre-wrap">
                {character.custom_instructions}
              </p>
            </div>
          )}
        </div>

        <div className="px-6 py-4 border-t border-slate-800 bg-slate-950/60 flex flex-wrap items-center justify-between gap-3">
          <div>
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-red-950 text-xs font-medium text-red-300 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete Character
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={async () => {
                    await onDelete(character);
                    setConfirmDelete(false);
                    onClose();
                  }}
                  className="px-3 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-xs font-medium text-white"
                >
                  Confirm Delete
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="px-3 py-2 rounded-lg text-xs text-slate-400 hover:text-slate-200"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                onClose();
                onEdit(character);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors"
            >
              <Pencil className="w-3.5 h-3.5" />
              Edit
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                onChatWith(character);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white transition-colors"
            >
              <MessageSquare className="w-3.5 h-3.5" />
              Chat &amp; Memory
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
