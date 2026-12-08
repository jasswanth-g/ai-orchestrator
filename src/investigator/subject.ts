/**
 * What an investigation is about. Azure DevOps work items keep their own id;
 * a task from a chat (WhatsApp, Teams) has no work item, so it is investigated
 * under minus its todo-brain task id (task #12 → -12). Reports, reviews and the
 * Developer then work the same for both.
 */
export const isChat = (id: number) => id < 0;
export const chatTaskId = (id: number) => String(-id);
export const chatSubject = (taskId: string) => -Number(taskId);

/** "Bug 21524" / "Task #12" — callers that know the ADO type pass it. */
export const subjectName = (id: number, type = 'Work item') => (isChat(id) ? `Task #${-id}` : `${type} ${id}`);

/** Folder / branch-safe name: "bug-21524" or "task-12". */
export const subjectSlug = (id: number) => (isChat(id) ? `task-${-id}` : `bug-${id}`);
