import { SESSION_COOKIE } from "@caseloop/core/middleware/auth";

/** All Set-Cookie header values from a response, including multiple headers. */
function setCookiesOf(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.() ?? [];
  if (values.length === 0) {
    const single = res.headers.get("set-cookie");
    if (single !== null) values.push(single);
  }
  return values;
}

/** The full `cl_session=...` Set-Cookie header (attributes included). */
export function sessionSetCookieOf(res: Response): string {
  const cookie = setCookiesOf(res).find((value) =>
    value.startsWith(`${SESSION_COOKIE}=`),
  );
  if (cookie === undefined) {
    throw new Error(`response has no ${SESSION_COOKIE} Set-Cookie header`);
  }
  return cookie;
}

/** The `cl_session=<token>` cookie pair, ready to send in a Cookie header. */
export function sessionCookieOf(res: Response): string {
  return sessionSetCookieOf(res).split(";")[0];
}

/** The raw session token from a response's Set-Cookie header. */
export function sessionTokenOf(res: Response): string {
  return sessionCookieOf(res).slice(SESSION_COOKIE.length + 1);
}
