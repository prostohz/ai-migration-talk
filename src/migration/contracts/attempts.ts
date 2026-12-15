import type { Design, Requirement } from "./validation.js";

function requirementKey(items: Requirement[]) {
  return items
    .map(({ importer, dependency, code }) =>
      JSON.stringify([importer, dependency, code]),
    )
    .sort();
}

export function designKey(draft: Design) {
  return JSON.stringify([
    draft.declarations
      .map(({ file, text }) => JSON.stringify([file, text]))
      .sort(),
    requirementKey(draft.requirements),
  ]);
}

// У каждой партии сквозные номера каталогов и свой лимит на каждый
// набор требований, даже если к прежнему набору вернулись через несколько раундов.
export class DesignAttempts {
  private total = 0;
  private readonly byRequirements = new Map<string, (string | undefined)[]>();

  next(incoming: Requirement[], draft: Design | undefined, feedback: string) {
    const key = JSON.stringify(requirementKey(incoming));
    const states = this.byRequirements.get(key) ?? [];
    this.byRequirements.set(key, states);

    // При ошибке разбора ответа попытку учитываем, но черновика для сравнения нет.
    const state = draft && JSON.stringify([feedback, designKey(draft)]);
    if (state && states.includes(state)) return;
    states.push(state);
    return { attempt: ++this.total, requirementAttempt: states.length };
  }
}
