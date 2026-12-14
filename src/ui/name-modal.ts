let activeCloseModal: (() => void) | null = null;

// [ID 1.7] 이름 입력 모달 열림 여부/닫기 노출 -> 입력창 포커스가 빠진 상태에서도 Esc로 모달만 안전하게 닫기 위함
export function isNameModalOpen(): boolean {
  return activeCloseModal !== null;
}

export function closeNameModal(): void {
  activeCloseModal?.();
}

// [ID 6.5] 새 파일 / 새 폴더 생성용 경량 모달 (WebView2 window.prompt 차단 대응 + 옵시디언 미니멀 디자인)
export function openNamePromptModal(options: {
  title: string;
  placeholder: string;
  initialValue?: string;
  confirmLabel?: string;
  onConfirm: (value: string) => void | Promise<void>;
}): void {
  closeNameModal();

  const backdrop = document.createElement("div");
  backdrop.className = "wfb-modal-backdrop";

  const dialog = document.createElement("div");
  dialog.className = "wfb-modal-dialog";

  const heading = document.createElement("div");
  heading.className = "wfb-modal-title";
  heading.textContent = options.title;
  dialog.appendChild(heading);

  const input = document.createElement("input");
  input.type = "text";
  input.className = "wfb-modal-input";
  input.placeholder = options.placeholder;
  input.value = options.initialValue ?? "";
  dialog.appendChild(input);

  const actions = document.createElement("div");
  actions.className = "wfb-modal-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "wfb-btn-secondary";
  cancelBtn.textContent = "취소";

  const okBtn = document.createElement("button");
  okBtn.type = "button";
  okBtn.className = "wfb-btn-primary";
  okBtn.textContent = options.confirmLabel ?? "생성";

  actions.appendChild(cancelBtn);
  actions.appendChild(okBtn);
  dialog.appendChild(actions);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  const close = () => {
    if (activeCloseModal === close) {
      activeCloseModal = null;
    }
    backdrop.remove();
  };
  activeCloseModal = close;

  const submit = () => {
    const val = input.value.trim();
    if (!val) return;
    close();
    void options.onConfirm(val);
  };

  cancelBtn.addEventListener("click", close);
  okBtn.addEventListener("click", submit);
  backdrop.addEventListener("mousedown", (e) => {
    if (e.target === backdrop) close();
  });

  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.code === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.code === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      submit();
    }
  });

  requestAnimationFrame(() => {
    input.focus();
    const dotIdx = input.value.lastIndexOf(".");
    if (dotIdx > 0) {
      input.setSelectionRange(0, dotIdx);
    } else {
      input.select();
    }
  });
}
