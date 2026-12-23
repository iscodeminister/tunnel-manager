// IPv4 networks in CIDR notation.

import { isIPv4 } from "net";

const ipToInt = ip => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
const intToIp = n => [24, 16, 8, 0].map(shift => Math.floor(n / 2 ** shift) % 256).join(".");

/** Parses "192.168.1.0/24, 10.0.0.5". Network and broadcast addresses are left out of each range. */
export function parseNetworks(value) {
  return value.split(",").map(item => item.trim()).filter(Boolean).map(item => {
    const [ip, bits = "32", extra] = item.split("/");
    const prefix = Number(bits);
    if (extra !== undefined || !isIPv4(ip) || !/^\d{1,2}$/.test(bits) || prefix < 8 || prefix > 32) {
      throw new Error(`LAN_NETWORKS: "${item}" is not an IPv4 CIDR like 192.168.1.0/24 (prefix /8 to /32)`);
    }
    const size = 2 ** (32 - prefix);
    const base = Math.floor(ipToInt(ip) / size) * size;
    // /31 and /32 have no separate network and broadcast address.
    const edge = prefix >= 31 ? 0 : 1;
    return { cidr: `${intToIp(base)}/${prefix}`, first: intToIp(base + edge), last: intToIp(base + size - 1 - edge) };
  });
}

export function networkContains(networks, host) {
  if (typeof host !== "string" || !isIPv4(host)) return false;
  const n = ipToInt(host);
  return networks.some(net => n >= ipToInt(net.first) && n <= ipToInt(net.last));
}

export const describeNetworks = networks =>
  networks.map(net => net.first === net.last ? net.first : `${net.first} - ${net.last}`).join(", ");
