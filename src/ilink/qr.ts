import { renderSVG } from "uqr";

/** Render the official QR payload locally. Do not send it to a third-party QR service. */
export function qrSvg(payload: string): string {
  return renderSVG(payload, {
    ecc: "M",
    border: 2,
    pixelSize: 4,
    whiteColor: "#ffffff",
    blackColor: "#10231c",
  });
}
