import type { Answer, Option } from "@agentdesk/contract";

// An option's label, or its id when the decision has no such option.
function optionLabel(options: readonly Option[] | null, id: string) {
  return options?.find((option) => option.id === id)?.label ?? id;
}

// An answer as the user reads it: Approve or Reject, option labels, or the
// text itself. Shared by the UI and notification actions without loading screens.
export function formatAnswer(answer: Answer, options: readonly Option[] | null): string {
  switch (answer.kind) {
    case "approve":
      return "Approve";
    case "reject":
      return "Reject";
    case "option":
      return optionLabel(options, answer.option_id);
    case "options":
      return answer.option_ids.map((id) => optionLabel(options, id)).join(", ");
    case "text":
      return answer.text;
  }
}
