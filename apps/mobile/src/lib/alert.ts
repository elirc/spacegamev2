import { Alert as NativeAlert, Platform, type AlertButton, type AlertOptions } from "react-native";

export const Alert = {
  alert(title: string, message?: string, buttons?: AlertButton[], options?: AlertOptions) {
    if (Platform.OS !== "web") return NativeAlert.alert(title, message, buttons, options);
    if (typeof window === "undefined") return;
    const actions = buttons?.filter((b) => b.style !== "cancel") ?? [];
    if (!actions.length) { window.alert([title, message].filter(Boolean).join("\n\n")); return; }
    if (window.confirm([title, message].filter(Boolean).join("\n\n"))) actions[actions.length - 1].onPress?.();
    else buttons?.find((b) => b.style === "cancel")?.onPress?.();
  },
};
