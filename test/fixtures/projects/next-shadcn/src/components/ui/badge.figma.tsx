import figma from "@figma/code-connect";
import { Badge } from "@/components/ui/badge";

figma.connect(Badge, "https://www.figma.com/design/abc123/Kit?node-id=20-1", {
  props: {
    variant: figma.enum("Type", { Default: "default", Outline: "outline", Neutral: "secondary" }),
    children: figma.string("Label"),
  },
  example: (props) => <Badge variant={props.variant}>{props.children}</Badge>,
});
