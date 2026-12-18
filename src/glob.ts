/**
 * Segment-aware globs over repository-relative POSIX paths: `*` and `?` never cross `/`, and a
 * `**` segment spans zero or more whole segments. Nothing else is special.
 */

function segmentRegex(pattern: string): RegExp {
  let source = "^";
  for (const char of pattern) {
    if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${source}$`, "u");
}

export function globMatch(path: string, pattern: string): boolean {
  const parts = path.split("/");
  const pats = pattern.split("/");
  const compiled = pats.map((p) => (p === "**" ? null : segmentRegex(p)));

  const walk = (i: number, j: number): boolean => {
    while (j < pats.length) {
      const regex = compiled[j];
      if (regex === null || regex === undefined) {
        if (j + 1 === pats.length) return true;
        for (let k = i; k <= parts.length; k++) {
          if (walk(k, j + 1)) return true;
        }
        return false;
      }
      const part = parts[i];
      if (part === undefined || !regex.test(part)) return false;
      i++;
      j++;
    }
    return i === parts.length;
  };
  return walk(0, 0);
}

export function hasGlob(pattern: string): boolean {
  return /[*?]/.test(pattern);
}
