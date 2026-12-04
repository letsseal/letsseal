type KeyPair = { mlDsa87: string; p384: string };

export type TrustMetadataPins = {
  offline: KeyPair;
  online: KeyPair;
  slhDsaBackupKeyId: string | null;
  minDelegationVersion: number;
  minVersion: number;
  minEpoch: number;
  minTreeSize: number;
};

type Cutoff = { height: number; hash: string } | null;
type State = {
  version: number;
  epoch: number;
  minTreeSize: number;
  digest: string;
  delegationVersion: number;
  delegationDigest: string;
  delegationMinVersion: number;
  delegationMinEpoch: number;
  delegationMinTreeSize: number;
  legacyCutoffBlock: Cutoff;
};

export function verifyTrustMetadata(
  bytes: Buffer, pins: TrustMetadataPins, previous: State | null, now?: number,
): {
  policy: {
    version: number;
    epoch: number;
    issuedAt: number;
    expires: number;
    minTreeSize: number;
    trustedRoot: { certificateAuthorities: unknown[]; tlogs: unknown[] };
    legacyCutoffBlock: Cutoff;
  };
  state: State;
};
