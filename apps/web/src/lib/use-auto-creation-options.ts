import { useEffect, useState } from "react";
import {
  AutoCreationClient,
  normalizeAutoOptions,
  type AutoCreationOptionsView,
} from "./auto-creation-client";

const client = new AutoCreationClient();

/** Same read-only preflight on the creator page and in the operator console. Never submits a task. */
export function useAutoCreationOptions() {
  const [options, setOptions] = useState<AutoCreationOptionsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    let active = true;
    void client
      .options(controller.signal)
      .then(normalizeAutoOptions)
      .catch(() => null)
      .then((next) => {
        clearTimeout(timeout);
        if (!active) return;
        setOptions(next);
        setLoading(false);
      });
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [version]);

  function recheck() {
    if (loading) return;
    setLoading(true);
    setVersion((current) => current + 1);
  }

  return { options, loading, recheck };
}
