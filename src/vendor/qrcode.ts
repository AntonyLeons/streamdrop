const QR_BUNDLE_URL = new URL("../../public/static/vendor/qrcode.min.js", import.meta.url)

let cached: string | undefined

export async function getQRCodeVendorJS(): Promise<string> {
  if (cached) return cached
  const text = await Bun.file(QR_BUNDLE_URL).text()
  cached = text
  return text
}
