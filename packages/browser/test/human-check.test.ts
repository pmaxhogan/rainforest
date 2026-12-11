import { expect, test } from "vitest";
import { humanCheckUrl } from "../src/session.ts";

/**
 * humanCheckUrl decides which page may be handed to the owner in a normal browser tab
 * when the store answers with its "continue shopping" check. Both lists are written out
 * by hand on purpose: this is the whole of what may be opened, and everything else is not.
 */

test("only the store's own check page, over https, is handed to the owner", () => {
  const accepted: [string, string][] = [
    ["https://www.amazon.com/checkpoint/continue", "https://www.amazon.com/checkpoint/continue"],
    [
      "https://www.amazon.com/checkpoint/continue?return_to=%2Fgp%2Fcart%2Fview.html&k=a%20b",
      "https://www.amazon.com/checkpoint/continue?return_to=%2Fgp%2Fcart%2Fview.html&k=a%20b",
    ],
    // The address is handed on exactly as the URL parser writes it, so a space or a quote
    // can never reach a command line as itself.
    [
      'https://www.amazon.com/checkpoint/continue?q=a b"c',
      "https://www.amazon.com/checkpoint/continue?q=a%20b%22c",
    ],
    ["https://WWW.AMAZON.COM/checkpoint/step/two", "https://www.amazon.com/checkpoint/step/two"],
    [
      "https://www.amazon.com:443/checkpoint/continue",
      "https://www.amazon.com/checkpoint/continue",
    ],
  ];
  expect(accepted).toHaveLength(5);
  for (const [url, handed] of accepted) expect(humanCheckUrl(url), url).toBe(handed);
});

test("everything else is refused, and a missing or malformed address is refused too", () => {
  const refused: unknown[] = [
    undefined,
    null,
    "",
    42,
    {},
    "not a url",
    "/checkpoint/continue",
    // not https
    "http://www.amazon.com/checkpoint/continue",
    "javascript:alert(1)//www.amazon.com/checkpoint/continue",
    "file:///checkpoint/continue",
    // not exactly the store's host
    "https://amazon.com/checkpoint/continue",
    "https://smile.amazon.com/checkpoint/continue",
    "https://www.amazon.com.example.net/checkpoint/continue",
    "https://www.amazon.com./checkpoint/continue",
    "https://www.amazon.co.uk/checkpoint/continue",
    "https://www.example.com/checkpoint/continue",
    "https://www.amazon.com@www.example.com/checkpoint/continue",
    // a port or credentials
    "https://www.amazon.com:8443/checkpoint/continue",
    "https://user@www.amazon.com/checkpoint/continue",
    "https://user:pw@www.amazon.com/checkpoint/continue",
    // not the check
    "https://www.amazon.com/",
    "https://www.amazon.com/checkpoint",
    "https://www.amazon.com/checkpointx/continue",
    "https://www.amazon.com/gp/checkpoint/continue",
    "https://www.amazon.com/dp/B0FAKE0001?next=/checkpoint/continue",
    "https://www.amazon.com/x/../checkpoint/../ap/signin",
    // other pages only the owner can handle are not opened by this path
    "https://www.amazon.com/ap/signin",
    "https://www.amazon.com/ax/claim/intent",
    "https://www.amazon.com/errors/validateCaptcha",
    "https://www.amazon.com/gp/buy/spc/handlers/display.html",
    // absurdly long
    "https://www.amazon.com/checkpoint/continue?x=" + "a".repeat(5000),
  ];
  expect(refused).toHaveLength(31);
  for (const url of refused) expect(humanCheckUrl(url), String(url).slice(0, 80)).toBeNull();
});
