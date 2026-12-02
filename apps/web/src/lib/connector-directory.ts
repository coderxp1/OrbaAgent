export const featuredApps = [
  "github",
  "notion",
  "slack",
  "googlecalendar",
  "gmail",
  "googledrive",
  "shopify",
  "instagram",
] as const;

export const popularCategories = {
  Productivity: ["notion", "slack", "googlecalendar", "gmail", "googledrive"],
  Development: ["github"],
  "Social media": ["instagram", "facebook", "linkedin", "youtube", "discord"],
  Business: ["shopify", "salesforce", "heygen"],
} as const;

export const appDescriptions: Record<string, string> = {
  github: "Browse repositories you can access.",
  notion: "Find pages shared with your connection.",
  slack: "Search messages in your workspace.",
  googlecalendar: "Read events from your calendars.",
  gmail: "Find emails in your mailbox.",
  googledrive: "Browse files and documents.",
  shopify: "Connect your store and commerce data.",
  instagram: "Connect your Instagram business account.",
};

export const readCapabilities: Record<string, string> = {
  GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER: "List repositories you can access",
  NOTION_SEARCH_NOTION_PAGE: "Find pages you share with the integration",
  SLACK_SEARCH_MESSAGES: "Search workspace messages you can access",
  GOOGLECALENDAR_EVENTS_LIST: "List events from calendars you can access",
};
