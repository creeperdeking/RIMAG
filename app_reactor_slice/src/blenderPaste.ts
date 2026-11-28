/** Download Blender's paste file to the computer that is viewing the page.

Ctrl+V in the 3D View reads copybuffer.blend from Blender's temporary folder.
theca.fr builds that file on the server. Chrome on Windows rejects writing into
Temp from the page, so the browser downloads the file and the user saves it there.
*/

export function downloadBlend(bytes: ArrayBuffer): void {
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "copybuffer.blend";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
