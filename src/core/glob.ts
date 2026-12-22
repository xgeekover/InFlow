/** `*` matches anything but `/`, `**` and `#` match everything, `+` as a whole level matches one MQTT level. */
export function globMatch(pattern: string, value: string): boolean {
  if (pattern === '' || pattern === value) return true;
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*' && pattern[i + 1] === '*') {
      source += '.*';
      i++;
    } else if (ch === '*') source += '[^/]*';
    else if (ch === '#' && i === pattern.length - 1) source += '.*';
    else if (ch === '+' && (i === 0 || pattern[i - 1] === '/') && (i === pattern.length - 1 || pattern[i + 1] === '/'))
      source += '[^/]+';
    else source += ch.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'su').test(value);
}
