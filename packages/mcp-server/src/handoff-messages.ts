import { briefChoiceSchema, isResolvedChoice } from '../../intentspec-format/briefChoices';

/** The hosted choices still open to an answer, each with the page that opens on it. */
function openQuestions(sourceUrl: string, context: unknown) {
    const choices = (context as { briefChoices?: unknown } | undefined)?.briefChoices;
    if (!Array.isArray(choices)) return [];

    return choices.flatMap(value => {
        const choice = briefChoiceSchema.safeParse(value);
        if (!choice.success || isResolvedChoice(choice.data) || choice.data.isQuarantined) return [];

        const { id, question, recommendation, alternative } = choice.data;
        const url = new URL(sourceUrl);
        url.searchParams.set('question', id);
        return [{ question, recommendation, alternative, url: url.href }];
    });
}

/** Create chat-ready messages from the hosted choices, without request or evidence text. */
export function handoffMessages(sourceUrl: string, context: unknown): string[] {
    return openQuestions(sourceUrl, context).map(({ question, recommendation, alternative, url }) => [
        question,
        ...(recommendation ? [`Suggested: ${recommendation}`] : []),
        ...(alternative ? [`Alternative: ${alternative}`] : []),
        `Answer this question: ${url}`,
    ].join('\n'));
}

/**
 * After an approval in the browser, that tab makes the link and the message a colleague can use
 * without signing in (components/repo-onboarding/SendQuestion.tsx). The agent points there: given
 * messages with sign-in links, it wrote its own around them in 2 of 15 runs.
 */
export function browserTabHandoff(sourceUrl: string, context: unknown): string[] {
    const questions = openQuestions(sourceUrl, context);
    if (!questions.length) return [];
    return [
        `${questions.length === 1 ? 'The question is' : `The ${questions.length} questions are`} open in the browser tab where the person approved the connection. `
            + 'Tell the person to go to that tab, select Create link for a teammate, and send the message it shows. The colleague can answer without signing in. '
            + 'Do not write the message or answer the question yourself: only that tab has a link the colleague can open.',
        '',
        `If the tab is closed or shows no question, the person can open ${questions.length === 1 ? 'it' : 'one'} here and select Create guest link. These pages ask for sign-in, so they are for the person, not the colleague:`,
        ...questions.map(({ question, url }) => `- ${question} ${url}`),
        '',
        'A workspace member must choose to use the reply before you can apply it.',
    ];
}

export const guestQuestionHandoff = 'The links above ask the colleague to sign in. If the colleague may not use Pathmode, tell the developer not to send them: open the question link themselves, select Create guest link, review the preview, and send the message it gives. The colleague can answer that one without a Pathmode account. A workspace member must choose to use the reply before you can apply it.';
