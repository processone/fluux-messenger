export async function copyToClipboard(text: string): Promise<void> {
  await writeClipboard(text)
}

export async function tryCopyToClipboard(text: string): Promise<boolean> {
  try {
    return await writeClipboard(text)
  } catch {
    return false
  }
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const textarea = document.createElement('textarea')
    textarea.value = text
    document.body.appendChild(textarea)
    try {
      textarea.select()
      return document.execCommand('copy')
    } finally {
      textarea.remove()
    }
  }
}
