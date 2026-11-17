"""The embedder: a small ImageNet backbone, a linear head, an L2-normalised
embedding. Normalisation of the input lives INSIDE the module (and so inside
every exported graph): a runtime feeds RGB floats in [0, 1] and nothing else.
"""
from __future__ import annotations

import torch
import torch.nn as nn
import torch.nn.functional as F
import torchvision

BACKBONES = {
    # name: (constructor, ImageNet weights enum name, feature channels)
    "mobilenet_v3_small": (torchvision.models.mobilenet_v3_small, "MobileNet_V3_Small_Weights", 576),
    "mobilenet_v3_large": (torchvision.models.mobilenet_v3_large, "MobileNet_V3_Large_Weights", 960),
    "efficientnet_b0": (torchvision.models.efficientnet_b0, "EfficientNet_B0_Weights", 1280),
}


class Embedder(nn.Module):
    def __init__(self, dim: int = 128, backbone: str = "mobilenet_v3_small", pretrained: bool = True):
        super().__init__()
        ctor, weights_name, channels = BACKBONES[backbone]
        weights = getattr(torchvision.models, weights_name).IMAGENET1K_V1 if pretrained else None
        self.features = ctor(weights=weights).features
        self.head = nn.Linear(channels, dim)
        self.bn = nn.BatchNorm1d(dim)
        self.register_buffer("mean", torch.tensor([0.485, 0.456, 0.406]).view(1, 3, 1, 1))
        self.register_buffer("std", torch.tensor([0.229, 0.224, 0.225]).view(1, 3, 1, 1))
        self.dim = dim
        self.backbone = backbone

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        """x: N x 3 x H x W, RGB in [0, 1] -> N x dim, unit length."""
        x = (x - self.mean) / self.std
        f = self.features(x).mean(dim=(2, 3))
        return F.normalize(self.bn(self.head(f)), dim=1)


class _HardSwish(nn.Module):
    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return x * F.relu6(x + 3.0) / 6.0


class _HardSigmoid(nn.Module):
    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return F.relu6(x + 3.0) / 6.0


def portable(model: nn.Module) -> nn.Module:
    """The same network with hard-swish / hard-sigmoid spelled out as add, relu6,
    multiply and divide, for export. The TFJS converter otherwise fuses
    hard-swish into the convolutions (`_fusedhardswish`), which TF.js has no
    kernel for. The numbers do not change.
    """
    for name, child in model.named_children():
        if isinstance(child, nn.Hardswish):
            setattr(model, name, _HardSwish())
        elif isinstance(child, nn.Hardsigmoid):
            setattr(model, name, _HardSigmoid())
        else:
            portable(child)
    return model


def load_checkpoint(path, device="cpu") -> tuple[Embedder, dict]:
    ck = torch.load(path, map_location=device, weights_only=False)
    cfg = ck["config"]
    model = Embedder(dim=cfg["dim"], backbone=cfg["backbone"], pretrained=False)
    model.load_state_dict(ck["model"])
    model.to(device).eval()
    return model, ck
