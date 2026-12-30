import { type KeyObject, sign } from "node:crypto";

/** A certificate request (PKCS #10) for `names` by an EC P-256 key, in DER: the few pieces of ASN.1 it takes. */
export function certificateRequest(names: string[], privateKey: KeyObject, publicKey: KeyObject): Buffer {
  const info = seq(
    tlv(0x02, Buffer.from([0])), // version
    seq(), // no subject: the names are in the extension
    publicKey.export({ format: "der", type: "spki" }),
    tlv(0xa0, seq(oid("2a864886f70d01090e"), tlv(0x31, seq(seq(oid("551d11"), tlv(0x04, seq(...names.map((n) => tlv(0x82, Buffer.from(n, "latin1")))))))))), // subjectAltName
  );
  return seq(info, seq(oid("2a8648ce3d040302")), tlv(0x03, Buffer.concat([Buffer.from([0]), sign("sha256", info, privateKey)])));
}

function tlv(tag: number, body: Buffer): Buffer {
  const n = body.length;
  const length = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const seq = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const oid = (hex: string) => tlv(0x06, Buffer.from(hex, "hex"));
