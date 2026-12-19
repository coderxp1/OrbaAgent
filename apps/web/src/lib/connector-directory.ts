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
  Productivity: [
    "notion",
    "slack",
    "googlecalendar",
    "gmail",
    "googledrive",
    "outlook",
    "microsoft_teams",
    "share_point",
    "asana",
    "box",
  ],
  Development: ["github", "linear"],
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
  outlook: "Work with Outlook mail and calendars.",
  microsoft_teams: "Find conversations in Microsoft Teams.",
  share_point: "Find files and sites in your workspace.",
  asana: "Find projects and tasks.",
  box: "Find shared files.",
  linear: "Find issues and projects.",
  salesforce: "Find records in your workspace.",
};

export const chatApps = {
  slack: { slug: "slack", name: "Slack" },
  gmail: { slug: "gmail", name: "Gmail" },
  google_calendar: { slug: "googlecalendar", name: "Google Calendar" },
  outlook_calendar: { slug: "outlook", name: "Outlook Calendar" },
  google_drive: { slug: "googledrive", name: "Google Drive" },
  teams: { slug: "microsoft_teams", name: "Microsoft Teams" },
  outlook: { slug: "outlook", name: "Outlook" },
  sharepoint: { slug: "share_point", name: "SharePoint & OneDrive" },
  asana: { slug: "asana", name: "Asana" },
  box: { slug: "box", name: "Box" },
  github: { slug: "github", name: "GitHub" },
  linear: { slug: "linear", name: "Linear" },
  notion: { slug: "notion", name: "Notion" },
  salesforce: { slug: "salesforce", name: "Salesforce" },
} as const;

export type ChatConnector = keyof typeof chatApps;
export const previewApps = [
  ...Object.values(chatApps).filter(({ name }) => name !== "Outlook Calendar"),
  { slug: "shopify", name: "Shopify" },
  { slug: "instagram", name: "Instagram" },
];

export const readCapabilities: Record<string, string> = {
  MICROSOFT_TEAMS_LIST_USER_JOINED_TEAMS: "List the Microsoft Teams you’ve joined",
  SALESFORCE_EXECUTE_SOSL_SEARCH: "Search Salesforce records you can access",
  OUTLOOK_LIST_EVENTS: "List events in your Outlook calendar",
  ASANA_GET_MULTIPLE_PROJECTS: "List Asana projects you can access",
  BOX_SEARCH_FOR_CONTENT: "Search Box files you can access",
  LINEAR_SEARCH_ISSUES: "Search Linear issues you can access",
  SHARE_POINT_GET_SITE_BY_ID: "Look up a SharePoint site by ID",
  GMAIL_FETCH_EMAILS: "Find email messages you can access",
  GOOGLEDRIVE_FIND_FILE: "Find files by name in Google Drive",
  GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER: "List repositories you can access",
  NOTION_SEARCH_NOTION_PAGE: "Find pages you share with the integration",
  SLACK_SEARCH_MESSAGES: "Search workspace messages you can access",
  GOOGLECALENDAR_EVENTS_LIST: "List events from calendars you can access",
};
