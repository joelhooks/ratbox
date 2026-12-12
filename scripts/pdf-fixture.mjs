export function fixturePdf(phrase = "The split keyboard has a twelve degree tenting angle.") {
  const pages = ["Reference equipment", phrase, "End of paper"]
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  for (const page of pages) {
    const stream = "BT /F1 14 Tf 45 710 Td (" + page + ") Tj ET\n"
    objects.push(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents " +
        (objects.length + 2) +
        " 0 R >>",
      "<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream",
    )
  }
  let body = "%PDF-1.4\n"
  const offsets = []
  objects.forEach((obj, i) => {
    offsets.push(body.length)
    body += i + 1 + " 0 obj\n" + obj + "\nendobj\n"
  })
  const offset = body.length
  body += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n"
  for (const at of offsets) body += String(at).padStart(10, "0") + " 00000 n \n"
  return Buffer.from(
    body +
      "trailer\n<< /Size " +
      (objects.length + 1) +
      " /Root 1 0 R >>\nstartxref\n" +
      offset +
      "\n%%EOF\n",
  )
}
