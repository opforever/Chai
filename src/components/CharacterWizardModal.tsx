import { useEffect, useRef, useState } from 'react';
import { Upload, X } from 'lucide-react';
import type { AnswerLength, Character, CharacterGender } from '../core/types';
import { apiFetch } from '../lib/apiClient';
import { CharacterAvatar } from './CharacterAvatar';

export interface DiscordGuildOption {
  id: string;
  name: string;
}

interface CharacterWizardModalProps {
  isOpen: boolean;
  editingCharacter: Character | null;
  discordGuilds?: DiscordGuildOption[];
  defaultGuildId?: string | null;
  onClose: () => void;
  onSaved: (character: Character, greeting?: string, warning?: string | null) => void;
}

type WizardStep = 'page1' | 'intermediate' | 'page2' | 'advanced';

async function compressAvatarFile(file: File): Promise<string> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === 'string'
        ? resolve(reader.result)
        : reject(new Error('Could not read image file.'));
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });

  // Preserve animated GIFs if already under 750 KB; downscale static images for fast Discord webhook rendering
  if (file.type === 'image/gif' && rawDataUrl.length <= 1_000_000) {
    return rawDataUrl;
  }

  return new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 256;
      const scale = Math.min(1, maxDim / Math.max(img.width || maxDim, img.height || maxDim));
      const width = Math.max(1, Math.round((img.width || maxDim) * scale));
      const height = Math.max(1, Math.round((img.height || maxDim) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(rawDataUrl);
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      const outputMime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
      const compressed = canvas.toDataURL(outputMime, 0.86);
      // If PNG was large, fall back to compact JPEG
      if (compressed.length > 300_000 && outputMime === 'image/png') {
        resolve(canvas.toDataURL('image/jpeg', 0.86));
      } else {
        resolve(compressed.length < rawDataUrl.length ? compressed : rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

export function CharacterWizardModal({
  isOpen,
  editingCharacter,
  discordGuilds = [],
  defaultGuildId = null,
  onClose,
  onSaved,
}: CharacterWizardModalProps) {
  const [step, setStep] = useState<WizardStep>('page1');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [name, setName] = useState('');
  const [traits, setTraits] = useState('');
  const [gender, setGender] = useState<CharacterGender | ''>('');
  const [appearance, setAppearance] = useState('');

  const [backstory, setBackstory] = useState('');
  const [answerLength, setAnswerLength] = useState<AnswerLength | ''>('');
  const [nsfwEnabled, setNsfwEnabled] = useState<boolean>(false);
  const [guildId, setGuildId] = useState<string>('');

  const [speakingStyle, setSpeakingStyle] = useState('');
  const [exampleDialogue, setExampleDialogue] = useState('');
  const [customInstructions, setCustomInstructions] = useState('');

  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    if (editingCharacter) {
      setStep('page1');
      setAvatarUrl(editingCharacter.avatar_url || '');
      setName(editingCharacter.name);
      setTraits(editingCharacter.personality_traits.join(', '));
      setGender(editingCharacter.gender);
      setAppearance(editingCharacter.appearance);
      setBackstory(editingCharacter.backstory);
      setAnswerLength(editingCharacter.answer_length);
      setNsfwEnabled(editingCharacter.nsfw_enabled);
      setGuildId(editingCharacter.guild_id || defaultGuildId || '');
      setSpeakingStyle(editingCharacter.speaking_style || '');
      setExampleDialogue(editingCharacter.example_dialogue || '');
      setCustomInstructions(editingCharacter.custom_instructions || '');
    } else {
      setStep('page1');
      setAvatarUrl('');
      setName('');
      setTraits('');
      setGender('');
      setAppearance('');
      setBackstory('');
      setAnswerLength('');
      setNsfwEnabled(false);
      setGuildId(defaultGuildId || discordGuilds[0]?.id || '');
      setSpeakingStyle('');
      setExampleDialogue('');
      setCustomInstructions('');
    }
  }, [isOpen, editingCharacter, defaultGuildId, discordGuilds]);

  if (!isOpen) return null;

  const handleFileChange = async (file: File | null) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Please upload an image file (PNG, JPG, WebP, or GIF).');
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      setError('Image must be under 8 MB.');
      return;
    }
    try {
      const processed = await compressAvatarFile(file);
      if (processed.length > 1_200_000) {
        setError('Image is still too large after compression. Try a smaller PNG or JPEG.');
        return;
      }
      setAvatarUrl(processed);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handlePage1Submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Character name is required.');
      return;
    }
    if (!traits.trim()) {
      setError('Enter at least one personality trait.');
      return;
    }
    if (!gender) {
      setError('Please select a gender.');
      return;
    }
    if (!appearance.trim()) {
      setError('Please describe the character appearance.');
      return;
    }
    setError(null);
    if (editingCharacter) {
      setStep('page2');
    } else {
      setStep('intermediate');
    }
  };

  const handleFinalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!backstory.trim()) {
      setError('Short backstory is required.');
      return;
    }
    if (!answerLength) {
      setError('Please select an answer length.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const payload = {
        name: name.trim(),
        avatar_url: avatarUrl.trim() || null,
        guild_id: guildId.trim() || null,
        personality_traits: traits
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        gender: (gender || 'Other') as CharacterGender,
        appearance: appearance.trim(),
        backstory: backstory.trim(),
        answer_length: answerLength as AnswerLength,
        nsfw_enabled: nsfwEnabled,
        speaking_style: speakingStyle.trim(),
        example_dialogue: exampleDialogue.trim(),
        custom_instructions: customInstructions.trim(),
      };

      const url = editingCharacter
        ? `/api/characters/${editingCharacter.id}`
        : '/api/characters';
      const method = editingCharacter ? 'PATCH' : 'POST';

      const res = await apiFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to save character.');
      }

      onSaved(data.character, data.greeting, data.discordRoleWarning ?? null);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wizard-modal-title"
    >
      <div className="w-full max-w-xl bg-slate-900 border border-slate-800 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800">
          <div>
            <h2
              id="wizard-modal-title"
              className="text-lg font-display font-semibold text-slate-100"
            >
              {editingCharacter
                ? `Edit ${editingCharacter.name}`
                : 'Create an AI character'}
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {step === 'page1' && 'Step 1 of 2 · Identity & Appearance'}
              {step === 'intermediate' && 'Page 1 Saved · Ready for Step 2'}
              {step === 'page2' && 'Step 2 of 2 · Backstory & Response Rules'}
              {step === 'advanced' && 'Optional · Dashboard Customization'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close character modal"
            className="p-2 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step switcher when editing */}
        {editingCharacter && (
          <div className="flex items-center gap-1 px-6 pt-3 border-b border-slate-800 bg-slate-950/40">
            {(['page1', 'page2', 'advanced'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setStep(tab)}
                className={`px-3 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  step === tab
                    ? 'border-indigo-500 text-indigo-400'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab === 'page1'
                  ? 'Identity'
                  : tab === 'page2'
                    ? 'Backstory & Limits'
                    : 'Voice & Custom Rules'}
              </button>
            ))}
          </div>
        )}

        {/* Body */}
        <div className="overflow-y-auto px-6 py-5 space-y-4">
          {error && (
            <div
              role="alert"
              className="px-3.5 py-2.5 rounded-lg bg-red-950/60 border border-red-800/70 text-xs text-red-200"
            >
              {error}
            </div>
          )}

          {step === 'page1' && (
            <form id="page1-form" onSubmit={handlePage1Submit} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Profile picture
                </label>
                <div className="flex items-center gap-4">
                  <CharacterAvatar name={name || 'AI'} avatarUrl={avatarUrl || null} size="lg" />
                  <div className="flex-1 space-y-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-200 transition-colors"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        Upload image
                      </button>
                      {avatarUrl && (
                        <button
                          type="button"
                          onClick={() => setAvatarUrl('')}
                          className="px-2.5 py-1.5 rounded-lg text-xs text-slate-400 hover:text-slate-200"
                        >
                          Remove
                        </button>
                      )}
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={(e) => handleFileChange(e.target.files?.[0] ?? null)}
                      />
                    </div>
                    <input
                      type="url"
                      aria-label="Profile picture URL"
                      value={avatarUrl.startsWith('data:') ? '' : avatarUrl}
                      onChange={(e) => setAvatarUrl(e.target.value)}
                      placeholder="Or paste https:// image URL"
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>
              </div>

              <div>
                <label
                  htmlFor="char-name-input"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Character name <span className="text-red-400">*</span>
                </label>
                <input
                  id="char-name-input"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="E.g.: John, Sarah, etc."
                  maxLength={60}
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                />
              </div>

               <div>
                <label
                  htmlFor="char-traits-input"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Personality traits <span className="text-red-400">*</span>
                </label>
                <input
                  id="char-traits-input"
                  type="text"
                  value={traits}
                  onChange={(e) => setTraits(e.target.value)}
                  placeholder="Separated with commas (e.g.: kind, helpful, flirty)"
                  maxLength={1000}
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label
                  htmlFor="char-gender-select"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Gender <span className="text-red-400">*</span>
                </label>
                <select
                  id="char-gender-select"
                  value={gender}
                  onChange={(e) => setGender(e.target.value as CharacterGender)}
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
                >
                  <option value="">Make a selection</option>
                  <option value="Male">Male</option>
                  <option value="Female">Female</option>
                  <option value="Non-binary">Non-binary</option>
                  <option value="Other">Other</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="char-appearance-input"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Appearance <span className="text-red-400">*</span>
                </label>
                <textarea
                  id="char-appearance-input"
                  rows={3}
                  value={appearance}
                  onChange={(e) => setAppearance(e.target.value)}
                  placeholder="Describe the character's appearance"
                  maxLength={4000}
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 resize-none"
                />
              </div>
            </form>
          )}

          {step === 'intermediate' && (
            <div className="py-6 space-y-4">
              <div className="p-4 rounded-lg bg-slate-950 border border-slate-800 space-y-3">
                <p className="text-sm text-slate-200">
                  Page 1 saved. Click continue to finish character creation.
                </p>
                <div className="text-xs text-slate-400 flex items-center gap-2">
                  <span>{name}</span>
                  <span aria-hidden="true">·</span>
                  <span>{gender}</span>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{traits}</span>
                </div>
                <div className="pt-1 flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setStep('page2')}
                    className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-sm font-medium text-white transition-colors"
                  >
                    Continue setup
                  </button>
                  <button
                    type="button"
                    onClick={() => setStep('page1')}
                    className="px-3 py-2 rounded-lg text-xs text-slate-400 hover:text-slate-200"
                  >
                    Back to Page 1
                  </button>
                </div>
              </div>
            </div>
          )}

          {step === 'page2' && (
            <form id="page2-form" onSubmit={handleFinalSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="char-backstory-input"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Short backstory <span className="text-red-400">*</span>
                </label>
                <textarea
                  id="char-backstory-input"
                  rows={5}
                  value={backstory}
                  onChange={(e) => setBackstory(e.target.value)}
                  placeholder="Who is this character? (E.g.: He is the leader of the Soviet Union)"
                  maxLength={8000}
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label
                  htmlFor="char-length-select"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Answer length <span className="text-red-400">*</span>
                </label>
                <select
                  id="char-length-select"
                  value={answerLength}
                  onChange={(e) => setAnswerLength(e.target.value as AnswerLength)}
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
                >
                  <option value="">Make a selection</option>
                  <option value="short">Short (&lt;= 20 words)</option>
                  <option value="medium">Medium (&lt;= 50 words)</option>
                  <option value="long">Long (&lt;= 100 words)</option>
                  <option value="very_long">Very long (&lt;= 200 words)</option>
                </select>
              </div>

              <fieldset>
                <legend className="block text-xs font-medium text-slate-300 mb-2">
                  NSFW content <span className="text-red-400">*</span>
                </legend>
                <div className="space-y-2">
                  <label className="flex items-center gap-2.5 text-sm text-slate-200 cursor-pointer">
                    <input
                      type="radio"
                      name="nsfw_content"
                      checked={nsfwEnabled === true}
                      onChange={() => setNsfwEnabled(true)}
                      className="accent-indigo-500 w-4 h-4"
                    />
                    <span>Yes</span>
                  </label>
                  <label className="flex items-center gap-2.5 text-sm text-slate-200 cursor-pointer">
                    <input
                      type="radio"
                      name="nsfw_content"
                      checked={nsfwEnabled === false}
                      onChange={() => setNsfwEnabled(false)}
                      className="accent-indigo-500 w-4 h-4"
                    />
                    <span>No</span>
                  </label>
                </div>
              </fieldset>

              {discordGuilds.length > 0 && (
                <div>
                  <label
                    htmlFor="char-guild-select"
                    className="block text-xs font-medium text-slate-300 mb-1.5"
                  >
                    Discord Server (@Role mention)
                  </label>
                  <select
                    id="char-guild-select"
                    value={guildId}
                    onChange={(e) => setGuildId(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="">Global only (no Discord @Role)</option>
                    {discordGuilds.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-slate-500 mt-1">
                    Automatically creates a mentionable <code className="text-slate-300">@{name.trim() || 'Character'}</code> role in that server.
                  </p>
                </div>
              )}

              {!editingCharacter && (
                <div className="pt-2 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => setStep('advanced')}
                    className="text-xs font-medium text-indigo-400 hover:text-indigo-300"
                  >
                    + Customize speaking style &amp; custom rules (optional)
                  </button>
                </div>
              )}
            </form>
          )}

          {step === 'advanced' && (
            <form id="advanced-form" onSubmit={handleFinalSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="char-style-input"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Speaking style
                </label>
                <input
                  id="char-style-input"
                  type="text"
                  value={speakingStyle}
                  onChange={(e) => setSpeakingStyle(e.target.value)}
                  placeholder="E.g.: Dry humor, short sentences, archaic vocabulary"
                  maxLength={1000}
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label
                  htmlFor="char-dialogue-input"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Example dialogue
                </label>
                <textarea
                  id="char-dialogue-input"
                  rows={3}
                  value={exampleDialogue}
                  onChange={(e) => setExampleDialogue(e.target.value)}
                  placeholder={'User: How goes it?\nCharacter: Quiet enough to hear the relay hum.'}
                  maxLength={4000}
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div>
                <label
                  htmlFor="char-rules-input"
                  className="block text-xs font-medium text-slate-300 mb-1.5"
                >
                  Custom instructions
                </label>
                <textarea
                  id="char-rules-input"
                  rows={3}
                  value={customInstructions}
                  onChange={(e) => setCustomInstructions(e.target.value)}
                  placeholder="Special behavioral rules, lore boundaries, or catchphrases"
                  maxLength={4000}
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </form>
          )}
        </div>

        {/* Footer */}
        {step !== 'intermediate' && (
          <div className="flex items-center justify-between gap-3 px-6 py-4 border-t border-slate-800 bg-slate-950/60">
            <button
              type="button"
              onClick={
                step === 'page2'
                  ? () => setStep('page1')
                  : step === 'advanced'
                    ? () => setStep('page2')
                    : onClose
              }
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-sm font-medium text-slate-200 transition-colors"
            >
              {step === 'page1' ? 'Cancel' : 'Back'}
            </button>

            {step === 'page1' ? (
              <button
                type="submit"
                form="page1-form"
                className="px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-sm font-medium text-white transition-colors"
              >
                Submit
              </button>
            ) : (
              <button
                type="submit"
                form={step === 'page2' ? 'page2-form' : 'advanced-form'}
                disabled={submitting}
                className="px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-medium text-white transition-colors"
              >
                {submitting
                  ? 'Saving...'
                  : editingCharacter
                    ? 'Save Changes'
                    : 'Submit'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
