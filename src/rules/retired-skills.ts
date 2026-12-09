export const RETIRED_SKILLS: Record<string, string> = {
  "brain-design-review": "brain-visual-qa",
  "brain-qa-only": "brain-bug-hunt",
  "brain-ux-review": "brain-ux-redesign",
};

const SKILL_ID_PREFIX = "skill:";

export function successorOf(name: string): string {
  return RETIRED_SKILLS[name] ?? name;
}

export function predecessorsOf(name: string): string[] {
  return Object.entries(RETIRED_SKILLS)
    .filter(([, successor]) => successor === name)
    .map(([retired]) => retired);
}

function successorId(id: string): string {
  if (!id.startsWith(SKILL_ID_PREFIX)) return id;
  return SKILL_ID_PREFIX + successorOf(id.slice(SKILL_ID_PREFIX.length));
}

export function migrateRetiredIds(
  selected: string[],
  declined: string[]
): { selected: string[]; declined: string[] } {
  const answered = new Set([...selected, ...declined]);
  const carry = (ids: string[]): string[] => [
    ...new Set(
      ids.flatMap((id) => {
        const successor = successorId(id);
        if (successor === id) return [id];
        return answered.has(successor) ? [] : [successor];
      })
    ),
  ];
  return { selected: carry(selected), declined: carry(declined) };
}
