import { useEffect, useState } from 'react';

interface CharacterAvatarProps {
  name: string;
  avatarUrl: string | null;
  size?: 'sm' | 'md' | 'lg';
  shape?: 'rounded' | 'circle';
}

const SIZE_MAP = {
  sm: 'w-8 h-8 text-xs',
  md: 'w-10 h-10 text-sm',
  lg: 'w-14 h-14 text-base',
};

export function CharacterAvatar({
  name,
  avatarUrl,
  size = 'md',
  shape = 'rounded',
}: CharacterAvatarProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);

  const radiusClass = shape === 'circle' ? 'rounded-full' : 'rounded-xl';

  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('') || '?';

  if (!avatarUrl || failed) {
    return (
      <div
        className={`${SIZE_MAP[size]} shrink-0 ${radiusClass} bg-slate-800 border border-slate-700 flex items-center justify-center font-display font-semibold text-slate-200 select-none`}
        aria-hidden="true"
      >
        {initials}
      </div>
    );
  }

  return (
    <img
      src={avatarUrl}
      alt={`${name} avatar`}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`${SIZE_MAP[size]} shrink-0 ${radiusClass} object-cover border border-slate-800 bg-slate-800`}
    />
  );
}
