import { createSignal, createEffect, onCleanup, Show } from "solid-js";
import { isGatewayWaiting } from "./local-gateway-activity.mjs";

const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const id = "local-gateway-waiting";
export async function tui(api) {
  api.slots.register({
    slots: {
      session_prompt_right(_context, props) {
        const [frame, setFrame] = createSignal(0);
        const waiting = () => {
          const messages = api.state.session.messages(props.session_id);
          return isGatewayWaiting(
            api.state.session.status(props.session_id),
            messages,
            api.state.part(messages.at(-1)?.id ?? ""),
          );
        };
        createEffect(() => {
          if (!waiting()) return;
          const timer = setInterval(
            () => setFrame((n) => (n + 1) % frames.length),
            100,
          );
          onCleanup(() => clearInterval(timer));
        });
        return (
          <Show when={waiting()}>
            <text
              fg={api.theme.current.warning}
            >{`Thought: ${frames[frame()]}`}</text>
          </Show>
        );
      },
    },
  });
}

export default { id, tui };
