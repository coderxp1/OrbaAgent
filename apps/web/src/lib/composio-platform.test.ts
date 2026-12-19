import type Composio from "@composio/client";
import { expect, it, vi } from "vitest";
import { composioCatalog } from "./composio-platform";

it("coalesces paginated catalog reads and preserves provider metadata", async () => {
  const pilot = {
    slug: "googlecalendar",
    name: "Google Calendar",
    is_local_toolkit: false,
    deprecated: { toolkitId: "provider-reference" },
    composio_managed_auth_schemes: ["OAUTH2"],
    meta: {
      description: "Calendar",
      categories: [{ id: "cal", name: "Calendar" }],
      logo: "https://logos.composio.dev/api/googlecalendar",
    },
  };
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [pilot], next_cursor: "page-two" })
    .mockResolvedValueOnce({
      items: [
        {
          ...pilot,
          slug: "notion",
          name: "Notion",
          meta: { logo: "https://example.invalid/logo" },
        },
        { ...pilot, slug: "local", is_local_toolkit: true },
      ],
      next_cursor: null,
    });
  const client = { toolkits: { list } } as unknown as Composio;
  const [first, second] = await Promise.all([composioCatalog(client), composioCatalog(client)]);
  expect(first).toBe(second);
  expect(first.items.map((row) => row.slug)).toEqual(["googlecalendar", "notion"]);
  expect(first.items[0].managedOAuth).toBe(true);
  expect(first.items[0].categories).toEqual([{ id: "cal", name: "Calendar" }]);
  expect(first.items[0].logo).toBe(pilot.meta.logo);
  expect(first.items[1].logo).toBeUndefined();
  expect(list).toHaveBeenNthCalledWith(1, expect.objectContaining({ include_deprecated: false }));
  expect(list).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: "page-two" }));
  expect(await composioCatalog(client)).toBe(first);
  expect(list).toHaveBeenCalledTimes(2);
});
