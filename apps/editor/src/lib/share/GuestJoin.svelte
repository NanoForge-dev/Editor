<script lang="ts">
  import { DisplayName, SessionContract } from '@nanoforge-dev/editor-protocol';
  import { Button, Input } from '@nanoforge-dev/editor-ui';

  import { getEditor } from '$lib/editor/editor-context';
  import { errorMessage } from '$lib/editor/error-description';

  /** Called once the guest joined: the page loads again with its new session. */
  const { onjoined = () => location.reload() }: { onjoined?: () => void } = $props();

  const session = getEditor().rpc.api(SessionContract);
  let name = $state('');
  let busy = $state(false);
  let error = $state<string>();

  const join = async () => {
    if (busy) return;
    const parsed = DisplayName.safeParse(name);
    if (!parsed.success) {
      error = parsed.error.issues[0]?.message;
      return;
    }
    busy = true;
    error = undefined;
    try {
      await session.join({ name: parsed.data });
      onjoined();
    } catch (reason) {
      error = errorMessage(reason);
    } finally {
      busy = false;
    }
  };
</script>

<main class="join" aria-labelledby="join-title">
  <p class="brand">NanoForge</p>
  <h1 id="join-title">Join the shared project</h1>
  <p class="muted">
    Someone shared a project of their editor with you. Pick the name the others will see next to
    your changes.
  </p>
  <form
    class="form"
    onsubmit={(event) => {
      event.preventDefault();
      void join();
    }}
  >
    <label class="field">
      <span>Your name</span>
      <Input
        bind:value={name}
        maxlength={40}
        autocomplete="nickname"
        invalid={!!error}
        aria-describedby={error ? 'join-error' : undefined}
        {@attach (input: HTMLInputElement) => input.focus()}
      />
    </label>
    {#if error}<p id="join-error" class="error" role="alert">{error}</p>{/if}
    <div class="buttons">
      <Button variant="primary" type="submit" aria-disabled={busy}
        >{busy ? 'Joining…' : 'Join'}</Button
      >
    </div>
  </form>
</main>

<style>
  .join {
    display: grid;
    align-content: center;
    gap: var(--nf-space-3);
    width: min(480px, calc(100vw - 32px));
    min-height: 100vh;
    margin: 0 auto;
  }
  .brand {
    margin: 0;
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  h1 {
    margin: var(--nf-space-2) 0 0;
    font-size: var(--nf-font-size-lg);
    font-weight: 600;
  }
  .form {
    display: grid;
    gap: var(--nf-space-3);
  }
  .field {
    display: grid;
    gap: var(--nf-space-1);
    color: var(--nf-color-text-muted);
  }
  .muted {
    margin: 0;
    color: var(--nf-color-text-muted);
  }
  .error {
    margin: 0;
    color: var(--nf-color-danger);
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
  }
</style>
