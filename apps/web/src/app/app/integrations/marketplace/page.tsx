import ConnectorDirectory from "@/components/ConnectorDirectory";

const pilotNames: Record<string, string> = {
  github: "GitHub",
  notion: "Notion",
  googlecalendar: "Google Calendar",
  slack: "Slack",
};

export default async function ConnectorsPage({
  searchParams,
}: {
  searchParams: Promise<{ connector?: string | string[] }>;
}) {
  const { connector } = await searchParams;
  const name =
    typeof connector === "string" && Object.hasOwn(pilotNames, connector)
      ? pilotNames[connector]
      : undefined;
  return (
    <main>
      <ConnectorDirectory
        initialApp={name && typeof connector === "string" ? { slug: connector, name } : undefined}
      />
    </main>
  );
}
