// D1: image picking in web mode must use a plain hidden
// `<input type="file">`, never the File System Access picker.
// showOpenFilePicker opens a native OS dialog that browser
// automation cannot drive and that Firefox lacks entirely, so the
// slash-menu Image command opened a picker the demo could not
// complete, then silently swallowed the slash text when the pick
// came back empty. An input element is automatable (a file chooser
// event / setInputFiles targets it) and works in every browser.
const IMAGE_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml'

function pickFilesViaInput(accept: string, multiple: boolean): Promise<File[]> {
  if (typeof document === 'undefined') {
    return Promise.resolve([])
  }

  return new Promise<File[]>((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.multiple = multiple
    input.hidden = true

    const finish = (files: File[]) => {
      input.remove()
      resolve(files)
    }

    input.addEventListener('change', () => {
      finish(Array.from(input.files || []))
    }, { once: true })
    input.addEventListener('cancel', () => finish([]), { once: true })

    document.body.appendChild(input)
    input.click()
  })
}

export function pickImagesFromPhotoLibrary(options?: { multiple?: boolean }) {
  return pickFilesViaInput('image/*', options?.multiple ?? false)
}

/**
 * Pick one local image file through the hidden input element.
 * Returns null when the user cancels, so callers can leave the
 * editor untouched instead of deleting the slash trigger.
 */
export async function pickLocalImageFile(): Promise<File | null> {
  const files = await pickFilesViaInput(IMAGE_ACCEPT, false)
  return files[0] ?? null
}
