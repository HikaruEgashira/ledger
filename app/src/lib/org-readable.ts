/** Search silently returns 0 hits for an org the token lacks SAML access to; trust an empty result only if the org is readable. */
export const ORG_PROBE = `query($o: String!) { organization(login: $o) { repositories(first: 1) { nodes { nameWithOwner } } } }`;

export function assertOrgReadable(res: any): void {
  if (res?.errors?.length) throw new Error(`org not readable: ${res.errors.map((e: any) => e.message).join("; ")}`);
  if (!res?.data?.organization?.repositories?.nodes?.length) throw new Error("org not readable: no repositories visible");
}
