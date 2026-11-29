// The question a create raises, as a dialog over the create form: whether
// to set a master password before a workspace that is not on Imbue Cloud is
// created with backups under an account that has none
// (specs/master-password/spec.md, section 5.11). Its two answers each go on
// with the create, and putting it away creates nothing.

import m from "mithril";
import type { BackupsQuestionModel } from "../../../models/masterPassword";
import {
  BACKUPS_QUESTION_HEADING,
  BACKUPS_QUESTION_SENTENCE,
  NOT_NOW_LABEL,
  SET_MASTER_PASSWORD_LABEL,
} from "../../../models/masterPassword";
import { Button, ButtonSubmit } from "../../components/Button";
import { FormLabel, TextInput } from "../../components/FormControls";
import { DialogCloseButton, Modal } from "../../components/Modal";
import { Spinner } from "../../components/Spinner";
import { InlineError } from "../../components/errorDesign";

export interface BackupsQuestionDialogAttrs {
  model: BackupsQuestionModel;
}

export function BackupsQuestionDialog(): m.Component<BackupsQuestionDialogAttrs> {
  return {
    view(vnode) {
      const { model } = vnode.attrs;
      const cancel = (): void => model.cancel();
      return m(
        Modal,
        {
          id: "backups-question-dialog",
          isOpen: model.isAsking,
          size: "md",
          cardExtra: "relative",
          // An answer is on its way, or the dialog holds a typed password: a stray click does not put it away.
          isBackdropDismissable: false,
          onClose: cancel,
        },
        [
          m(DialogCloseButton, { onClose: cancel }),
          m(
            "form",
            {
              id: "backups-question-form",
              class: "flex flex-col gap-3",
              onsubmit: (event: Event) => {
                event.preventDefault();
                void model.setPassword();
              },
            },
            [
              m("h2", { class: "type-heading pr-8" }, BACKUPS_QUESTION_HEADING),
              m(
                "p",
                {
                  id: "backups-question-sentence",
                  class: "type-body text-secondary",
                },
                BACKUPS_QUESTION_SENTENCE,
              ),
              m("div", [
                m(
                  FormLabel,
                  { target: "backups-question-password" },
                  "Master password",
                ),
                m(TextInput, {
                  id: "backups-question-password",
                  name: "password",
                  type: "password",
                  autocomplete: "new-password",
                  required: true,
                  disabled: model.isBusy,
                  value: model.draft.password,
                  oninput: (event: InputEvent) => {
                    model.draft.password = (
                      event.target as HTMLInputElement
                    ).value;
                  },
                }),
              ]),
              m("div", [
                m(
                  FormLabel,
                  { target: "backups-question-confirm" },
                  "Type it again",
                ),
                m(TextInput, {
                  id: "backups-question-confirm",
                  name: "confirmation",
                  type: "password",
                  autocomplete: "new-password",
                  required: true,
                  disabled: model.isBusy,
                  value: model.draft.confirmation,
                  oninput: (event: InputEvent) => {
                    model.draft.confirmation = (
                      event.target as HTMLInputElement
                    ).value;
                  },
                }),
              ]),
              model.error
                ? m(
                    "div",
                    { id: "backups-question-error", role: "alert" },
                    m(InlineError, { message: model.error }),
                  )
                : null,
              m("div", { class: "flex items-center justify-end gap-2" }, [
                m(
                  Button,
                  {
                    id: "backups-question-decline",
                    variant: "secondary",
                    disabled: model.isBusy,
                    onclick: () => void model.decline(),
                  },
                  NOT_NOW_LABEL,
                ),
                m(
                  ButtonSubmit,
                  { id: "backups-question-set", disabled: model.isBusy },
                  model.isBusy
                    ? [m(Spinner, { size: "sm" }), "Working…"]
                    : SET_MASTER_PASSWORD_LABEL,
                ),
              ]),
            ],
          ),
        ],
      );
    },
  };
}
