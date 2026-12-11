export type TraeStorageCodec = { encode(value: string): Promise<string>; decode(value: string): Promise<string> };
export function installedTraeStorageCodec(app?: string): Promise<TraeStorageCodec>;
export function traeStorageCodecFromSource(source: string): TraeStorageCodec;
