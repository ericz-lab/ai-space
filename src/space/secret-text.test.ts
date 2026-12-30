import { expect, test } from "bun:test";
import { hasNamedSecret, hideNamedSecrets } from "./secret-text.ts";

const V = "hunter2secret99";

test("a value behind a secret's name is found and hidden, however the name is written", () => {
  for (const [text, hidden] of [
    [`OPENAI_API_KEY=${V}`, "OPENAI_API_KEY=[redacted]"],
    [`DB_PASSWORD=${V} DEBUG=1`, "DB_PASSWORD=[redacted] DEBUG=1"],
    [`AWS_SECRET_ACCESS_KEY=ab/${V}+x=`, "AWS_SECRET_ACCESS_KEY=[redacted]"],
    [`export GH_TOKEN="${V}"`, "export GH_TOKEN=[redacted]"],
    [`{"user":"eric","password":"${V}","n":1}`, '{"user":"eric","password":[redacted],"n":1}'],
    [`"api_key" : '${V}'`, '"api_key" : [redacted]'],
    [`"password": "abcdefgh\\"${V}"}`, '"password": [redacted]}'],
    [`body: "{\\"token\\":\\"${V}\\",\\"n\\":1}"`, 'body: "{\\"token\\":[redacted],\\"n\\":1}"'],
    // Cut in the middle of the value, as a page's text is.
    [`{"password":"${V}`, '{"password":[redacted]'],
    [`dbPassword: ${V}, botToken = ${V}`, "dbPassword: [redacted], botToken = [redacted]"],
    [`x-api-key: ${V}`, "x-api-key: [redacted]"],
    [`token := "${V}"`, "token := [redacted]"],
    [`token=${V}\ntoken=${V}`, "token=[redacted]\ntoken=[redacted]"],
    [`/cb?token=${V}&secret=${V}`, "/cb?token=[redacted]&secret=[redacted]"],
    [`Authorization: Token ${V}`, "Authorization: Token [redacted]"],
    [`{"authorization":"Basic ${V}"}`, '{"authorization":"Basic [redacted]"}'],
    [`Cookie: sid=${V}; theme=dark`, "Cookie: [redacted]"],
    [`set-cookie: sid=${V}; Path=/; HttpOnly; Secure\nnext line`, "set-cookie: [redacted]\nnext line"],
    [`{"cookie":"sid=${V}"}`, '{"cookie":"[redacted]"}'],
  ] as const) {
    expect(hideNamedSecrets(text)).toBe(hidden);
    expect([text, hasNamedSecret(text)]).toEqual([text, true]);
    // Hidden once, there is nothing left to find.
    expect(hideNamedSecrets(hidden)).toBe(hidden);
    expect([hidden, hasNamedSecret(hidden)]).toEqual([hidden, false]);
  }
});

test("words about secrets, types, variables and counts stay", () => {
  for (const text of [
    "token count: 1234567890",
    "tokens=500000000",
    "max_tokens: 128000000",
    "tokenizer: cl100k_base_x",
    "password: required",
    "Password: required!",
    "type A = { token: string; password?: string | undefined }",
    "function f(token: string) {}",
    "token: ${GITHUB_TOKEN}",
    "API_KEY=$OPENAI_API_KEY",
    "apiKey: process.env.OPENAI_API_KEY,",
    "password: ********",
    'token: ""',
    "if (token === expectedToken) return",
    "(token) => token.trimmed.value",
    "the password is kept in the keychain",
    "Authorization: header is missing",
    "Authorization: Token required",
    "Cookie: none was sent",
    "accept the cookie banner = done",
    "secretary: Annabelle-Smith",
  ]) {
    expect(hideNamedSecrets(text)).toBe(text);
    expect([text, hasNamedSecret(text)]).toEqual([text, false]);
  }
});

test("a short value is hidden from a page and does not hold a fact back", () => {
  expect(hideNamedSecrets("password=hunter2")).toBe("password=[redacted]");
  expect(hasNamedSecret("password=hunter2")).toBe(false);
});

test("a megabyte takes no time, whatever it repeats", () => {
  for (const unit of ["token", "token:", "token=", 'token="', "token='", 'token=\\"', "token=a&", 'token="\\"', "token ", "token\t \n", "cookie:", "cookie:a=", "cookie:a=b;", "a=b;", "authorization:", "authorization: token ", "Token", "aToken=", "a_", "\\", '"', " "]) {
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
    for (const t of [text, `token=${text}`, `token="${text}`, `cookie: ${text}`]) {
      const from = performance.now();
      hideNamedSecrets(t);
      hasNamedSecret(t);
      expect([unit, performance.now() - from < 1500]).toEqual([unit, true]);
    }
  }
}, 60_000);

test("a value of any length is hidden, and so is what follows it", () => {
  for (const [open, unit, close] of [['token="', "ab", '"'], ['token="', "ab", ""], ['token="', '\\"', '"'], ["token='", "ab", "'"], ['token=\\"', "ab", '\\"'], ["token=", "ab", ""], ["cookie: ", "a=bcdefghi;", ""]] as const) {
    const text = `${open}${unit.repeat(2_000_000 / unit.length)}${close}\npassword=hunter2222`;
    const hidden = hideNamedSecrets(text);
    expect([open, unit, hidden.length < 100, hidden.endsWith("\npassword=[redacted]"), hasNamedSecret(text)]).toEqual([open, unit, true, true, true]);
  }
});
