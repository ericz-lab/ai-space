import { expect, test } from "bun:test";
import { childHostEnv, serviceHostEnv } from "./host-env.ts";

const env = {
  HOME: "/home/x", USER: "x", LANG: "zh_CN.UTF-8", TMPDIR: "/tmp/x", NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem",
  HTTPS_PROXY: "http://proxy.corp:3128", HTTP_PROXY: "http://me:secret@proxy.corp:3128", APPDATA: "C:\\Users\\x\\AppData\\Roaming",
  SPACE_API_TOKEN: "t", ANTHROPIC_API_KEY: "k", AWS_SECRET_ACCESS_KEY: "s", SSH_AUTH_SOCK: "/tmp/agent",
};

test("a child gets the user, the language, the proxy and the certificates, and no secret", () => {
  expect(childHostEnv(env, "linux")).toEqual({ HOME: "/home/x", USER: "x", LANG: "zh_CN.UTF-8", TMPDIR: "/tmp/x", NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem", HTTPS_PROXY: "http://proxy.corp:3128" });
  expect(childHostEnv(env, "win32")).toMatchObject({ APPDATA: "C:\\Users\\x\\AppData\\Roaming" });
});

test("a service of its own gets only what the system does not set for it", () => {
  expect(serviceHostEnv(env)).toEqual({ LANG: "zh_CN.UTF-8", NODE_EXTRA_CA_CERTS: "/etc/ssl/corp-ca.pem", HTTPS_PROXY: "http://proxy.corp:3128" });
});
