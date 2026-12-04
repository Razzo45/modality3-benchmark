/**
 * The conditions every task is done under, said once to every model in the same words.
 *
 * A task message is written the way a client briefs a person: it speaks of "the designer",
 * invites questions, and can name a file that was never attached. A model that is not told how
 * the platform works can take the brief at its word and answer the client instead of doing the
 * work (run 20261204-124411-4bc6 delivered a note asking for an illustrator's artwork and
 * scored 0). These lines state facts about the platform. They say nothing about how to do a
 * task, and they are not different for any model.
 */
export const TASK_CONDITIONS = `You are the one doing this work. Where the task message speaks of a designer, an illustrator or whoever is to make the files, that is you, and nobody else will make or supply any part of them.
No one reads a question or answers one while a task is under way, and nothing will be supplied beyond what is attached. Where the task or its files leave something open, or name a thing that is not attached, decide it yourself and carry on. Only the files you deliver are judged.`;
