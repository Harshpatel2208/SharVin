interface InstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let pendingPrompt: InstallPromptEvent | null = null;

function clearPrompt() {
  pendingPrompt = null;
}

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  pendingPrompt = event as InstallPromptEvent;
});
window.addEventListener('appinstalled', clearPrompt);

export function consumeInstallPrompt() {
  const prompt = pendingPrompt;
  clearPrompt();
  return prompt;
}
