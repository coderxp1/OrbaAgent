import type { ChatMessage } from "@orbaagent/shared";

const build = /^(?:please\s+|can you\s+|could you\s+|i want you to\s+)*(?:build|create|make|develop|design|scaffold|implement|write)\b[^.!?\n]{0,180}\b(?:landing\s+page|website|storefront|dashboard|web\s+app(?:lication)?|application|app|browser\s+game|cli|command.line tool|script|api|software project)\b/i;
const briefSite = /^(?:please\s+)?(?:build|create|design|make)\s+(?:me\s+)?(?:a\s+)?(?:landing page|website)(?:\s+(?:for|about)\s+[\w-]+(?:\s+[\w-]+)?)?[.!?]*$/i;
const explicitSource = /\b(?:show|print|paste|display|give me)\b.{0,30}\b(?:the |raw |full )?(?:source code|html source|code)\b/i;
const change = /^(?:please\s+|can you\s+|could you\s+)*(?:change|add|remove|update|edit|revise|redesign|restyle|replace|rename|fix|make|switch|simplify|improve|finish|continue|try again|use|keep)\b/i;

function text(message?: ChatMessage) {
  return typeof message?.content === "string" ? message.content.trim()
    : message?.content?.filter(item => item.type === "text").map(item => item.text).join(" ").trim() ?? "";
}

export function projectTaskIntent(messages: ChatMessage[], hasProject: boolean) {
  const latest = messages.map(message => message.role).lastIndexOf("user");
  const prompt = text(messages[latest]);
  if (!prompt || explicitSource.test(prompt)) return;
  if (build.test(prompt) && !/\b(?:exploit|bruteforce|malware|credential stuffing)\b/i.test(prompt))
    return briefSite.test(prompt) && !hasProject ? "clarify" : "execute";
  const previous = messages.slice(0,latest).map(message => message.role).lastIndexOf("user");
  if (previous >= 0 && briefSite.test(text(messages[previous])) &&
      messages.slice(previous+1,latest).some(message => message.role === "assistant" && text(message).includes("?")) &&
      !/^(?:forget|cancel|stop|what|how|why|who|where|when|tell me|explain|thanks|thank you)\b/i.test(prompt) &&
      !/^(?:generate|create|make)\b.*\b(?:image|video|photo)\b/i.test(prompt)) return "execute";
  if (hasProject && (change.test(prompt) ||
      /^(?:please\s+)?(?:publish|validate)\b[^.!?\n]{0,100}\b(?:website|landing page|storefront|project|build)\b/i.test(prompt)) &&
      !/\b(?:video|my profile|my account|subscription|payment method)\b/i.test(prompt)) return "execute";
}

export function explicitlyRequiresPremiumReview(messages: readonly ChatMessage[]) {
  return messages.some(message => message.role === "user" &&
    /\b(?:premium|high-end|campaign-quality|award-winning|professional-grade)\b/i.test(text(message)) &&
    /\b(?:website|landing page|storefront|web application|web app)\b/i.test(text(message)));
}

export function explicitlyRequiresProjectPhotography(messages: readonly ChatMessage[]) {
  return messages.some(message => message.role === "user" &&
    /\b(?:photography|photographs|original imagery|photo gallery)\b/i.test(text(message)));
}
