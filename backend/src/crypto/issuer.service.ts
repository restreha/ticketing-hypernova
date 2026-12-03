import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { fromBase64Url, keyId, keyPairFromSeed, signCertificate, SignedCertificate, TicketCertificate, toBase64Url } from './ticket-token';

/**
 * Dueño de la clave privada de emisión (TICKET_SIGNING_KEY = semilla Ed25519 de 32 bytes
 * en base64). La clave privada solo vive en memoria del backend; se expone únicamente la
 * pública (y las anteriores, para rotar la clave sin invalidar certificados vigentes).
 */
@Injectable()
export class IssuerService {
  private readonly secretKey: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly kid: string;
  private readonly previous: { kid: string; publicKey: string }[];

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    const seed = fromBase64Url(config.issuerSigningKey);
    const kp = keyPairFromSeed(seed);
    this.secretKey = kp.secretKey;
    this.publicKey = kp.publicKey;
    this.kid = keyId(kp.publicKey);
    this.previous = config.issuerPreviousPublicKeys.map((pk) => {
      const bytes = fromBase64Url(pk);
      return { kid: keyId(bytes), publicKey: toBase64Url(bytes) };
    });
  }

  publicKeys(): { kid: string; publicKey: string; current: boolean }[] {
    return [
      { kid: this.kid, publicKey: toBase64Url(this.publicKey), current: true },
      ...this.previous.map((p) => ({ ...p, current: false })),
    ];
  }

  sign(cert: Omit<TicketCertificate, 'kid' | 'iat'>): SignedCertificate & { certificate: TicketCertificate } {
    const certificate: TicketCertificate = { kid: this.kid, ...cert, iat: Math.floor(Date.now() / 1000) };
    return { ...signCertificate(certificate, this.secretKey), certificate };
  }
}
